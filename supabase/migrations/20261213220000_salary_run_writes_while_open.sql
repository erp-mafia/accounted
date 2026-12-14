-- A write meant for a salary run before approval lands only while the run is
-- before approval, and a calculation's save cannot be approved half-way.
--
-- approve_salary_run (20261213213500) moves a run only while every roster row
-- is the one the approval checked. A write that found the run before
-- approval in an earlier request, and wrote after the approval committed,
-- was not held by that and landed on the approved run:
--   * the clear of the calculation (lib/salary/invalidate-calculation.ts)
--     picks the runs before approval in one request and clears their rows in
--     the next;
--   * a door that checked that its run is a draft (payslip lines, the roster,
--     this month's salary, utlägg and mileage lines, the review step's
--     overrides) writes after that check;
--   * a calculation checks that the run is a draft at its start and writes
--     seconds later, in many statements.
--
-- 1. salary_run_employees_while_open and salary_line_items_while_open hold a
--    write to its run's status at the moment it lands, for a request that
--    names a hold in its x-accounted-salary-run-open header
--    (lib/salary/open-run.ts): 'refuse' fails the statement (PT409
--    SALARY_RUN_NOT_OPEN, the run's status in the hint) when a row's run is
--    past review, 'skip' leaves that row as it is (the clear: a run past
--    review keeps its calculation). A payslip line held this way also clears
--    its roster row's calculation in the same statement: a line moves no
--    roster row, so without this an approval that read the row after a
--    calculation in the door's own gap would approve figures without the
--    line. A request without the header is not touched: the approval's and
--    the booking's own follow-up writes, a new run, a correction run, imports
--    and teardown write as before, and the header only ever narrows its own
--    request's write, so it is trusted for nothing else.
--    A new roster row and a payslip line take the run FOR SHARE, so they
--    wait for an approval in flight (FOR NO KEY UPDATE) and then see it. An
--    update or delete of a roster row already holds the row, which the
--    approval locks FOR SHARE while it decides, so it reads the run once it
--    has the row; taking the run as well would deadlock with the approval,
--    which takes the run before the rows.
--
-- 2. A calculation's save holds to a token of its own. begin_salary_run_save
--    starts it while the run is a draft and its roster is as read, and sets
--    salary_runs.save_token; every write of the save names the token in its
--    x-accounted-salary-save header and is refused (PT409
--    SALARY_RUN_SAVE_TAKEN_OVER) once another save has taken the run over;
--    the save's last write, the run totals, holds to the token too and
--    clears it. approve_salary_run refuses a run while a save holds it, so an
--    approval lands before a save begins (which then refuses) or after its
--    last write, never in between, whatever the roster holds. A save that
--    stopped half-way leaves its token until the next save of the run.
--
-- tests/pg/salary-run-writes-while-open.pg.test.ts drives all of it.

ALTER TABLE public.salary_runs ADD COLUMN save_token uuid;

COMMENT ON COLUMN public.salary_runs.save_token IS
  'The calculation whose save holds the run (begin_salary_run_save), cleared by its last write; NULL when none. approve_salary_run refuses the run while it is set.';

CREATE OR REPLACE FUNCTION public.salary_run_employees_while_open()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_headers text := current_setting('request.headers', true);
  v_hold    text;
  v_save    text;
  v_runs    uuid[];
  v_run     uuid;
  v_status  text;
  v_token   uuid;
BEGIN
  -- Most writes name no hold: they never parse the headers.
  IF strpos(coalesce(v_headers, ''), 'x-accounted-salary-') = 0 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  v_hold := v_headers::json ->> 'x-accounted-salary-run-open';
  IF v_hold NOT IN ('refuse', 'skip') THEN
    v_hold := NULL;
  END IF;
  v_save := v_headers::json ->> 'x-accounted-salary-save';
  -- Only the request's own statements: a delete cascading from the run is
  -- the run's (pg_trigger_depth, as enforce_company_writer_role).
  IF (v_hold IS NULL AND v_save IS NULL) OR pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  -- The run the row belongs to; for an update both the old and the new one.
  IF TG_OP = 'INSERT' THEN
    v_runs := ARRAY[NEW.salary_run_id];
  ELSIF TG_OP = 'DELETE' THEN
    v_runs := ARRAY[OLD.salary_run_id];
  ELSIF NEW.salary_run_id IS DISTINCT FROM OLD.salary_run_id THEN
    v_runs := ARRAY[OLD.salary_run_id, NEW.salary_run_id];
  ELSE
    v_runs := ARRAY[NEW.salary_run_id];
  END IF;

  FOREACH v_run IN ARRAY v_runs LOOP
    v_status := NULL;
    v_token := NULL;
    -- A new row, and a calculation's write, take the run FOR SHARE: they
    -- wait for an approval or a save's begin in flight (FOR NO KEY UPDATE)
    -- and then see it. An approval takes only a run no save holds: a save's
    -- write meets one only after another save took the run over and ended,
    -- and is refused then either way. A door's update or delete reads the
    -- run once it has the row (see above).
    IF TG_OP = 'INSERT' OR v_save IS NOT NULL THEN
      SELECT r.status, r.save_token INTO v_status, v_token FROM public.salary_runs r WHERE r.id = v_run FOR SHARE;
    ELSE
      SELECT r.status, r.save_token INTO v_status, v_token FROM public.salary_runs r WHERE r.id = v_run;
    END IF;
    -- No run at all: the foreign key answers that.
    CONTINUE WHEN v_status IS NULL;
    IF v_save IS NOT NULL AND v_token IS DISTINCT FROM v_save::uuid THEN
      RAISE EXCEPTION 'SALARY_RUN_SAVE_TAKEN_OVER'
        USING ERRCODE = 'PT409',
              DETAIL = format('salary run %s is no longer held by this calculation''s save', v_run);
    END IF;
    IF v_hold IS NOT NULL AND v_status NOT IN ('draft', 'review') THEN
      IF v_hold = 'skip' THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'SALARY_RUN_NOT_OPEN'
        USING ERRCODE = 'PT409',
              HINT = v_status,
              DETAIL = format('salary run %s is %s: past review since the write found it before approval', v_run, v_status);
    END IF;
  END LOOP;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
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
  v_save    text;
  v_rows    uuid[];
  v_row     uuid;
  v_run     uuid;
  v_status  text;
  v_token   uuid;
BEGIN
  IF strpos(coalesce(v_headers, ''), 'x-accounted-salary-') = 0 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  v_hold := v_headers::json ->> 'x-accounted-salary-run-open';
  IF v_hold NOT IN ('refuse', 'skip') THEN
    v_hold := NULL;
  END IF;
  v_save := v_headers::json ->> 'x-accounted-salary-save';
  -- Only the request's own statements: lines deleted with their roster row
  -- (ON DELETE CASCADE) were held by the row's own delete.
  IF (v_hold IS NULL AND v_save IS NULL) OR pg_trigger_depth() > 1 THEN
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
    v_token := NULL;
    SELECT sre.salary_run_id INTO v_run FROM public.salary_run_employees sre WHERE sre.id = v_row;
    SELECT r.status, r.save_token INTO v_status, v_token FROM public.salary_runs r WHERE r.id = v_run FOR SHARE;
    -- A row or run that is not there: the foreign keys answer that.
    CONTINUE WHEN v_status IS NULL;
    IF v_save IS NOT NULL AND v_token IS DISTINCT FROM v_save::uuid THEN
      RAISE EXCEPTION 'SALARY_RUN_SAVE_TAKEN_OVER'
        USING ERRCODE = 'PT409',
              DETAIL = format('salary run %s is no longer held by this calculation''s save', v_run);
    END IF;
    IF v_hold IS NOT NULL THEN
      IF v_status NOT IN ('draft', 'review') THEN
        IF v_hold = 'skip' THEN
          RETURN NULL;
        END IF;
        RAISE EXCEPTION 'SALARY_RUN_NOT_OPEN'
          USING ERRCODE = 'PT409',
                HINT = v_status,
                DETAIL = format('salary run %s is %s: past review since the write found it before approval', v_run, v_status);
      END IF;
      -- An input of the row changed: its calculation goes with it, in this
      -- statement, which also moves the row an approval holds to.
      UPDATE public.salary_run_employees SET calculation_breakdown = NULL WHERE id = v_row;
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
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_token uuid;
BEGIN
  -- The run, while it is a draft: an approval in flight (FOR NO KEY UPDATE)
  -- is waited for and then seen, and one that comes later waits for this.
  PERFORM 1
     FROM public.salary_runs
    WHERE id = p_salary_run_id
      AND company_id = p_company_id
      AND status = 'draft'
      FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Every roster row as the calculation read it, and no row it did not read.
  -- A change landing after this check meets the save's own row writes, which
  -- hold to the rows as read.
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

  -- A save that stopped half-way, or one still running, is taken over.
  UPDATE public.salary_runs
     SET save_token = gen_random_uuid()
   WHERE id = p_salary_run_id
     AND company_id = p_company_id
  RETURNING save_token INTO v_token;
  RETURN v_token;
END
$function$;

COMMENT ON FUNCTION public.begin_salary_run_save(uuid, uuid, jsonb) IS
  'Start a salary calculation''s save: while the run is a draft and every roster row is as the calculation read it (p_roster: id and updated_at), hold the run with a new save token and answer it. NULL when the run is not a draft or its roster changed since the read (lib/salary/run-calculation.ts).';

REVOKE ALL ON FUNCTION public.begin_salary_run_save(uuid, uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.begin_salary_run_save(uuid, uuid, jsonb) TO authenticated, service_role;

-- approve_salary_run as in 20261213213500, and not while a save holds the run.
CREATE OR REPLACE FUNCTION public.approve_salary_run(
  p_company_id uuid,
  p_salary_run_id uuid,
  p_from_status text,
  p_roster jsonb,
  p_approved_by uuid
)
RETURNS SETOF public.salary_runs
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_run public.salary_runs;
BEGIN
  -- The run, locked for the rest of the call: a second approval waits here
  -- and then finds it moved on. Not while a calculation's save holds it.
  PERFORM 1
     FROM public.salary_runs
    WHERE id = p_salary_run_id
      AND company_id = p_company_id
      AND status = p_from_status
      AND status IN ('draft', 'review')
      AND save_token IS NULL
      FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Every row of the roster, locked until the approval commits. The checks
  -- below each read what is committed once the locks are held.
  PERFORM 1
     FROM public.salary_run_employees
    WHERE salary_run_id = p_salary_run_id
      AND company_id = p_company_id
      FOR SHARE;

  -- A row without a calculation, a row the approval did not check or read at
  -- another updated_at, or a row it checked that is gone.
  IF EXISTS (
       SELECT 1
         FROM public.salary_run_employees sre
        WHERE sre.salary_run_id = p_salary_run_id
          AND sre.company_id = p_company_id
          AND (sre.calculation_breakdown IS NULL
               OR NOT EXISTS (
                    SELECT 1
                      FROM jsonb_to_recordset(p_roster) AS checked(id uuid, updated_at timestamptz)
                     WHERE checked.id = sre.id
                       AND checked.updated_at = sre.updated_at)))
     OR (SELECT count(*)
           FROM public.salary_run_employees
          WHERE salary_run_id = p_salary_run_id
            AND company_id = p_company_id)
        <> (SELECT count(DISTINCT checked.id)
              FROM jsonb_to_recordset(p_roster) AS checked(id uuid))
  THEN
    RETURN;
  END IF;

  UPDATE public.salary_runs
     SET status = 'approved',
         approved_by = p_approved_by,
         approved_at = now()
   WHERE id = p_salary_run_id
     AND company_id = p_company_id
     AND status = p_from_status
  RETURNING * INTO v_run;
  IF FOUND THEN
    RETURN NEXT v_run;
  END IF;
END
$function$;

NOTIFY pgrst, 'reload schema';
