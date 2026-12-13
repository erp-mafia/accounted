-- A write meant for a salary run before approval lands only while the run is
-- before approval.
--
-- approve_salary_run (20261213213500) moves a run only while every roster row
-- is the one the approval checked. A write that found the run before
-- approval in an earlier request, and writes after the approval committed,
-- was not held by that and landed on the approved run:
--   * the clear of the calculation (lib/salary/invalidate-calculation.ts)
--     picks the runs before approval in one request and clears their rows in
--     the next;
--   * a door that checked that its run is a draft (payslip lines, the roster,
--     this month's salary, utlägg and mileage lines, the review step's
--     overrides) writes after that check;
--   * a calculation checks that the run is a draft at its start and writes
--     seconds later.
--
-- 1. salary_run_employees_while_open and salary_line_items_while_open hold a
--    write to its run's status at the moment it lands, for a request that
--    names the hold in its x-accounted-salary-run-open header
--    (lib/salary/open-run.ts): 'refuse' fails the statement (PT409
--    SALARY_RUN_NOT_OPEN) when a row's run is no longer in draft or review,
--    'skip' leaves that row as it is (the clear: a run past review keeps its
--    calculation). A request without the header is not touched: the
--    approval's own follow-up writes, the booking, a new run, a correction
--    run, imports and teardown write as before, and the header only ever
--    narrows its own request's write, so it is trusted for nothing else.
--    A new roster row and a payslip line take the run FOR SHARE, so they
--    wait for an approval in flight (FOR NO KEY UPDATE) and then see it. An
--    update or delete of a roster row already holds the row, which the
--    approval locks FOR SHARE while it decides, so it reads the status as it
--    is once it has the row; taking the run as well would deadlock with the
--    approval, which takes the run before the rows.
--
-- 2. begin_salary_run_save starts a calculation's writes: while the run is a
--    draft (FOR SHARE: an approval in flight is waited for and then seen),
--    and only while every roster row is as the calculation read it, it clears
--    them all in one statement and answers each row's new updated_at, which
--    the calculation's own saves then hold to. Until the last row is saved
--    again the run has rows without a calculation, which approve_salary_run
--    refuses: an approval cannot land in the middle of a calculation's
--    writes, and one that landed before them makes this refuse.
--
-- tests/pg/salary-run-writes-while-open.pg.test.ts drives both.

CREATE OR REPLACE FUNCTION public.salary_run_employees_while_open()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_headers text := current_setting('request.headers', true);
  v_hold    text;
  v_run     uuid;
  v_status  text;
BEGIN
  -- Most writes name no hold: they never parse the headers.
  IF strpos(coalesce(v_headers, ''), 'x-accounted-salary-run-open') = 0 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  v_hold := v_headers::json ->> 'x-accounted-salary-run-open';
  -- Only the request's own statements: a delete cascading from the run is
  -- the run's (pg_trigger_depth, as enforce_company_writer_role).
  IF v_hold IS NULL OR v_hold NOT IN ('refuse', 'skip') OR pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_run := OLD.salary_run_id;
  ELSE
    v_run := NEW.salary_run_id;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT r.status INTO v_status FROM public.salary_runs r WHERE r.id = v_run FOR SHARE;
  ELSE
    SELECT r.status INTO v_status FROM public.salary_runs r WHERE r.id = v_run;
  END IF;

  -- Before approval, or no run at all (the foreign key answers that).
  IF v_status IS NULL OR v_status IN ('draft', 'review') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF v_hold = 'skip' THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'SALARY_RUN_NOT_OPEN'
    USING ERRCODE = 'PT409',
          DETAIL = format('salary run %s is %s: past review since the write found it before approval', v_run, coalesce(v_status, 'gone'));
END;
$function$;

CREATE OR REPLACE FUNCTION public.salary_line_items_while_open()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_headers text := current_setting('request.headers', true);
  v_hold    text;
  v_rows    uuid[];
  v_row     uuid;
  v_run     uuid;
  v_status  text;
BEGIN
  IF strpos(coalesce(v_headers, ''), 'x-accounted-salary-run-open') = 0 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  v_hold := v_headers::json ->> 'x-accounted-salary-run-open';
  -- Only the request's own statements: lines deleted with their roster row
  -- (ON DELETE CASCADE) were held by the row's own delete.
  IF v_hold IS NULL OR v_hold NOT IN ('refuse', 'skip') OR pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  -- The roster row the line belongs to; for an update both the old and the
  -- new one, since an update can move a line to another row.
  IF TG_OP = 'INSERT' THEN
    v_rows := ARRAY[NEW.salary_run_employee_id];
  ELSIF TG_OP = 'DELETE' THEN
    v_rows := ARRAY[OLD.salary_run_employee_id];
  ELSIF NEW.salary_run_employee_id IS DISTINCT FROM OLD.salary_run_employee_id THEN
    v_rows := ARRAY[OLD.salary_run_employee_id, NEW.salary_run_employee_id];
  ELSE
    v_rows := ARRAY[NEW.salary_run_employee_id];
  END IF;

  FOREACH v_row IN ARRAY v_rows LOOP
    v_run := NULL;
    v_status := NULL;
    SELECT sre.salary_run_id INTO v_run FROM public.salary_run_employees sre WHERE sre.id = v_row;
    SELECT r.status INTO v_status FROM public.salary_runs r WHERE r.id = v_run FOR SHARE;
    -- A row or run that is not there: the foreign keys answer that.
    IF v_status IS NOT NULL AND v_status NOT IN ('draft', 'review') THEN
      IF v_hold = 'skip' THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'SALARY_RUN_NOT_OPEN'
        USING ERRCODE = 'PT409',
              DETAIL = format('salary run %s is %s: past review since the write found it before approval', v_run, coalesce(v_status, 'gone'));
    END IF;
  END LOOP;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;

-- Postgres checks EXECUTE on a trigger function only at CREATE TRIGGER:
-- nothing calls these directly.
REVOKE ALL ON FUNCTION public.salary_run_employees_while_open() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salary_line_items_while_open() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER salary_run_employees_while_open
  BEFORE INSERT OR UPDATE OR DELETE ON public.salary_run_employees
  FOR EACH ROW EXECUTE FUNCTION public.salary_run_employees_while_open();

CREATE TRIGGER salary_line_items_while_open
  BEFORE INSERT OR UPDATE OR DELETE ON public.salary_line_items
  FOR EACH ROW EXECUTE FUNCTION public.salary_line_items_while_open();

CREATE OR REPLACE FUNCTION public.begin_salary_run_save(
  p_company_id uuid,
  p_salary_run_id uuid,
  p_roster jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_saved jsonb;
BEGIN
  -- The run, while it is a draft, held until the calculation's first write
  -- commits: an approval (FOR NO KEY UPDATE) waits for it, and this waits
  -- for an approval in flight and then finds the run moved on.
  PERFORM 1
     FROM public.salary_runs
    WHERE id = p_salary_run_id
      AND company_id = p_company_id
      AND status = 'draft'
      FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM 1
     FROM public.salary_run_employees
    WHERE salary_run_id = p_salary_run_id
      AND company_id = p_company_id
      FOR NO KEY UPDATE;

  -- Every row as the calculation read it, and no row it did not read.
  IF EXISTS (
       SELECT 1
         FROM public.salary_run_employees sre
        WHERE sre.salary_run_id = p_salary_run_id
          AND sre.company_id = p_company_id
          AND NOT EXISTS (
                SELECT 1
                  FROM jsonb_to_recordset(p_roster) AS read_as(id uuid, updated_at timestamptz)
                 WHERE read_as.id = sre.id
                   AND read_as.updated_at = sre.updated_at))
     OR (SELECT count(*)
           FROM public.salary_run_employees
          WHERE salary_run_id = p_salary_run_id
            AND company_id = p_company_id)
        <> (SELECT count(DISTINCT read_as.id)
              FROM jsonb_to_recordset(p_roster) AS read_as(id uuid))
  THEN
    RETURN NULL;
  END IF;

  WITH cleared AS (
    UPDATE public.salary_run_employees sre
       SET calculation_breakdown = NULL
     WHERE sre.salary_run_id = p_salary_run_id
       AND sre.company_id = p_company_id
    RETURNING sre.id, sre.updated_at
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', cleared.id, 'updated_at', cleared.updated_at)), '[]'::jsonb)
    INTO v_saved
    FROM cleared;
  RETURN v_saved;
END
$function$;

COMMENT ON FUNCTION public.begin_salary_run_save(uuid, uuid, jsonb) IS
  'Start a salary calculation''s writes: while the run is a draft and every roster row is as the calculation read it (p_roster: id and updated_at), clear every row''s calculation and answer each row''s new updated_at. NULL when the run is not a draft or its roster changed since the read (lib/salary/run-calculation.ts).';

REVOKE ALL ON FUNCTION public.begin_salary_run_save(uuid, uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.begin_salary_run_save(uuid, uuid, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
