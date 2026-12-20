-- A write of a salary calculation's input clears the calculations it changes
-- in its own statement, and a register day lands only while the run that
-- reads its date is still a draft.
--
-- An input in a table of its own (the employee card, absence and worked days,
-- pay inputs, förmån, recurring lines, opening balances, shift premium rules,
-- pay types, the run's payment date) is written between two clears, each a
-- request of its own (lib/salary/invalidate-calculation.ts). Two gaps stayed:
--   * a calculation that read the old input before the write began its save
--     just after it: the roster rows had not moved, so begin_salary_run_save
--     let it save in full, and the run could be approved with the old figures
--     before the second clear;
--   * the register lock (lib/salary/register-locks.ts) reads that the run is
--     a draft in one request and the day is written in a later one. A run
--     approved in between was paid without the day, and no later run read it.
--
-- salary_input_clears_open_runs closes both for a request that names what it
-- reaches in its x-accounted-salary-input header (lib/salary/open-run.ts), a
-- JSON object of two lists of run ids:
--   * drafts: the drafts that read the written days. One of them past draft
--     refuses the statement (PT409 SALARY_RUN_NOT_OPEN, the status in the
--     hint);
--   * spared: the runs before approval that do not read the write. The rows
--     of every other run before approval lose their calculation in the same
--     statement, which moves the updated_at that a calculation's begin, its
--     row writes and the approval hold to. A run the door never saw is not on
--     the list, so it is cleared too.
-- Which runs read a day stays decided in one place, the app. A run past
-- review keeps what it was approved with. A request without the header is not
-- touched: imports, seeds, teardown and older code write as before. The
-- header decides nothing but which calculations of the written row's own
-- company are cleared: a run it does not name is cleared, and a run it
-- spares is left as a request without the header leaves it.
--
-- The runs are taken FOR SHARE, in id order, before their rows, as an
-- approval and a save's begin take them (FOR NO KEY UPDATE): the write waits
-- for one in flight and then sees it, and one that comes later waits for the
-- write.
--
-- One statement can write the inputs of many employees, in any order. Two of
-- them at once would each hold a roster row the other wants next, so the
-- input writes of one company clear one at a time, behind an advisory lock.
-- A statement fires this trigger after its last row is written and takes the
-- lock before the runs and their rows. An employee card and a payment date
-- are written one at a time and go without it: the card reaches one
-- employee's rows, and the payment date's write holds its run already.
--
-- SECURITY DEFINER, like salary_line_items_while_open: a refusal or a clear
-- decided on a run the writer's row security hid would be wrong.
--
-- tests/pg/salary-input-clears-open-runs.pg.test.ts drives it.

CREATE OR REPLACE FUNCTION public.salary_input_clears_open_runs()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_headers text := current_setting('request.headers', true);
  v_input   jsonb;
  v_spared  uuid[];
  v_drafts  uuid[];
  v_row     jsonb;
  v_company uuid;
  v_open    uuid[] := '{}';
  v_run     record;
BEGIN
  -- Most writes name nothing: they never parse the headers. Only the
  -- request's own statements: a cascade is its parent's.
  IF strpos(coalesce(v_headers, ''), 'x-accounted-salary-input') = 0 OR pg_trigger_depth() > 1 THEN
    RETURN NULL;
  END IF;
  v_input := (v_headers::json ->> 'x-accounted-salary-input')::jsonb;
  IF v_input IS NULL THEN
    RETURN NULL;
  END IF;
  v_spared := ARRAY(SELECT jsonb_array_elements_text(coalesce(v_input -> 'spared', '[]'::jsonb))::uuid);
  v_drafts := ARRAY(SELECT jsonb_array_elements_text(coalesce(v_input -> 'drafts', '[]'::jsonb))::uuid);

  IF TG_OP = 'DELETE' THEN
    v_row := to_jsonb(OLD);
  ELSE
    v_row := to_jsonb(NEW);
  END IF;
  v_company := (v_row ->> 'company_id')::uuid;
  IF TG_ARGV[0] NOT IN ('employee', 'run') THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('salary-input:' || v_company::text, 0));
  END IF;

  FOR v_run IN
    SELECT r.id, r.status
      FROM public.salary_runs r
     WHERE r.company_id = v_company
       AND (TG_ARGV[0] <> 'run' OR r.id = (v_row ->> 'id')::uuid)
       AND (r.id = ANY (v_drafts)
            OR (r.status IN ('draft', 'review') AND r.id <> ALL (v_spared)))
     ORDER BY r.id
       FOR SHARE
  LOOP
    IF v_run.id = ANY (v_drafts) AND v_run.status <> 'draft' THEN
      RAISE EXCEPTION 'SALARY_RUN_NOT_OPEN'
        USING ERRCODE = 'PT409',
              HINT = v_run.status,
              DETAIL = format('salary run %s is %s: it read the written days and is past draft since the write was checked', v_run.id, v_run.status);
    END IF;
    v_open := v_open || v_run.id;
  END LOOP;

  -- Whose rows: the input's employee, or everyone on the runs. A row this
  -- statement has already cleared is left (one statement can write a whole
  -- quarter of days).
  UPDATE public.salary_run_employees sre
     SET calculation_breakdown = NULL
   WHERE sre.company_id = v_company
     AND sre.salary_run_id = ANY (v_open)
     AND (TG_ARGV[0] NOT IN ('employee', 'employee_id')
          OR sre.employee_id = (v_row ->> (CASE TG_ARGV[0] WHEN 'employee' THEN 'id' ELSE 'employee_id' END))::uuid)
     AND (sre.calculation_breakdown IS NOT NULL OR sre.updated_at IS DISTINCT FROM now());

  RETURN NULL;
END;
$function$;

-- Postgres checks EXECUTE on a trigger function only at CREATE TRIGGER:
-- nothing calls this directly.
REVOKE ALL ON FUNCTION public.salary_input_clears_open_runs() FROM PUBLIC, anon, authenticated;

-- The argument says whose rows the input reaches: 'employee' the row is the
-- employee, 'employee_id' the row names one, 'company' everyone, 'run' the
-- row is the run.
CREATE TRIGGER salary_input_clears_open_runs
  AFTER UPDATE ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('employee');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER INSERT OR UPDATE OR DELETE ON public.salary_absence_days
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('employee_id');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER INSERT OR UPDATE OR DELETE ON public.salary_worked_days
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('employee_id');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER INSERT OR UPDATE OR DELETE ON public.salary_pay_inputs
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('employee_id');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_benefits
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('employee_id');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_recurring_lines
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('employee_id');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_opening_balances
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('employee_id');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER INSERT OR UPDATE OR DELETE ON public.shift_premium_rules
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('company');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER UPDATE ON public.salary_pay_types
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('company');

CREATE TRIGGER salary_input_clears_open_runs
  AFTER UPDATE ON public.salary_runs
  FOR EACH ROW EXECUTE FUNCTION public.salary_input_clears_open_runs('run');
