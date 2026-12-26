-- Hours an employee reports can say when the break was.
-- pg-test: tests/pg/employee-worked-hours-reports.pg.test.ts
--
-- employee_worked_hours_reports held one start and one end. A report of a day
-- with a break then said how long the break was (the hours are fewer than the
-- times) but not when, and the OB rules go by the clock. shifts lists the
-- day's shifts as salary_worked_days.shifts does (20261226091347), and
-- approving the report writes them to the calendar.
--
-- WHAT CHANGES
-- ------------
-- 1. employee_worked_hours_reports.shifts, held to the shape of
--    salary_worked_days.shifts (worked_shifts_shape, 20261226091347).
-- 2. The functions that name a report's times name its shifts too: they do not
--    change once reported (employee_worked_hours_reports_guard), a day is in
--    the calendar as reported only with the same shifts
--    (worked_hours_report_day_registered), and a decision answers them
--    (decide_employee_worked_hours_report). Each is otherwise as it was in
--    20261209233617.
--
-- Additive: reports made before keep shifts NULL, one shift or no times.

-- =============================================================================
-- 1. The shifts an employee reports
-- =============================================================================
ALTER TABLE public.employee_worked_hours_reports
  ADD COLUMN shifts jsonb,
  ADD CONSTRAINT employee_worked_hours_reports_shifts_shape
    CHECK (public.worked_shifts_shape(shifts, start_time, end_time));

COMMENT ON COLUMN public.employee_worked_hours_reports.shifts IS
  'The shifts of a day the employee worked in more than one, or with a break whose time they gave, as in salary_worked_days.shifts. NULL for one shift (start_time, end_time) or no times.';

-- =============================================================================
-- 2. The functions that name a report's times
-- =============================================================================
CREATE OR REPLACE FUNCTION public.employee_worked_hours_reports_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.login_id IS DISTINCT FROM OLD.login_id
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.work_date IS DISTINCT FROM OLD.work_date
     OR NEW.hours IS DISTINCT FROM OLD.hours
     OR NEW.start_time IS DISTINCT FROM OLD.start_time
     OR NEW.end_time IS DISTINCT FROM OLD.end_time
     OR NEW.shifts IS DISTINCT FROM OLD.shifts
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_IMMUTABLE: what the employee reported does not change'
      USING ERRCODE = 'check_violation';
  END IF;

  -- No person's session decides a report: the server does, through
  -- decide_employee_worked_hours_report (sessions hold no UPDATE grant either).
  IF public.jwt_caller_is_end_user() THEN
    RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED: a report is decided by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    -- Only a lapsed approval claim is taken again (a new approver and time).
    IF OLD.status <> 'approving'
       AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by
            OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
            OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
            OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at) THEN
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED: a decision is made once, with its status'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- pending -> approving (claimed), rejected or withdrawn;
  -- approving -> approved (the day is registered) or pending (released);
  -- approving -> rejected only after a takeover (decide_employee_worked_hours_report
  -- has found the day not in the calendar as reported).
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('approving', 'rejected', 'withdrawn'))
    OR (OLD.status = 'approving' AND NEW.status IN ('approved', 'pending'))
    OR (OLD.status = 'approving' AND NEW.status = 'rejected' AND OLD.taken_over_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED: the report is already %', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

-- Whether the report's day is in the calendar as reported: the same hours,
-- and the same times and shifts when the report has times (a report without
-- times keeps the day's stored ones when approved, so then the hours alone say
-- it).
CREATE OR REPLACE FUNCTION public.worked_hours_report_day_registered(p_report public.employee_worked_hours_reports)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.salary_worked_days d
     WHERE d.company_id = p_report.company_id
       AND d.employee_id = p_report.employee_id
       AND d.work_date = p_report.work_date
       AND d.hours = p_report.hours
       AND (
         p_report.start_time IS NULL
         OR (
           d.start_time = p_report.start_time
           AND d.end_time = p_report.end_time
           AND d.shifts IS NOT DISTINCT FROM p_report.shifts
         )
       )
  );
$$;

CREATE OR REPLACE FUNCTION public.decide_employee_worked_hours_report(
  p_company_id uuid,
  p_report_id  uuid,
  p_actor      uuid,
  p_action     text,
  p_claimed_at timestamptz DEFAULT NULL,
  p_note       text DEFAULT NULL
)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
DECLARE
  v_row public.employee_worked_hours_reports%ROWTYPE;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN: decide_employee_worked_hours_report is called by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('claim', 'approve', 'release', 'reject') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: unknown action %', p_action
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_actor IS NULL OR NOT EXISTS (
    SELECT 1
      FROM public.company_members cm
      JOIN public.companies c ON c.id = cm.company_id
     WHERE cm.company_id = p_company_id
       AND cm.user_id = p_actor
       AND cm.role IN ('owner', 'admin', 'member')
       AND c.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: no write access to company %', p_company_id
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_row
    FROM public.employee_worked_hours_reports
   WHERE id = p_report_id
     AND company_id = p_company_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND: report % not found', p_report_id
      USING ERRCODE = 'no_data_found';
  END IF;
  -- An employee who also writes in the company does not approve or reject
  -- their own hours: someone else does. They withdraw a waiting report
  -- through their own employee door instead.
  IF v_row.requested_by = p_actor THEN
    RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_OWN: the person who reported the hours does not decide them'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_action = 'claim' THEN
    -- A waiting report is approved only for a day of the employment: the
    -- employer may have set the end date, or moved the start, after the
    -- report was made. Then it can be rejected. A takeover goes on with an
    -- approval already under way, so the report never gets stuck approving.
    IF v_row.status = 'pending'
       AND NOT public.worked_hours_day_in_employment(v_row.company_id, v_row.employee_id, v_row.work_date) THEN
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_NOT_EMPLOYED: % is not a day of the employment', v_row.work_date
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_row.status = 'pending' THEN
      UPDATE public.employee_worked_hours_reports
         SET status = 'approving', decided_by = p_actor, decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.status = 'approving' AND v_row.decided_at < v_now - interval '2 minutes' THEN
      -- A lapsed claim: its server may have registered the day before it
      -- stopped, so this claim is a takeover and is never released.
      UPDATE public.employee_worked_hours_reports
         SET decided_by = p_actor,
             decided_at = v_now,
             decision_note = NULL,
             taken_over_at = COALESCE(v_row.taken_over_at, v_now)
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.status = 'approving' THEN
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS: the report is being approved'
        USING ERRCODE = 'lock_not_available';
    ELSE
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_action IN ('approve', 'release') THEN
    IF v_row.status <> 'approving'
       OR v_row.decided_by IS DISTINCT FROM p_actor
       OR p_claimed_at IS NULL
       OR v_row.decided_at IS DISTINCT FROM p_claimed_at THEN
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS: the claim is no longer this one'
        USING ERRCODE = 'lock_not_available';
    END IF;
    IF p_action = 'approve' THEN
      UPDATE public.employee_worked_hours_reports
         SET status = 'approved', decided_at = v_now, decision_note = NULLIF(btrim(p_note), '')
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.taken_over_at IS NOT NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS: a claim that took over a lapsed one is not released'
        USING ERRCODE = 'lock_not_available';
    ELSIF public.worked_hours_report_day_registered(v_row) THEN
      -- A write of this claim still under way when the server read the
      -- calendar can have registered the day since (the row lock above waits
      -- for a write that holds the report): a report whose day is there is
      -- approved, never sent back to wait, where it could be rejected.
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED: the reported day is in the calendar; approve the report'
        USING ERRCODE = 'check_violation';
    ELSE
      UPDATE public.employee_worked_hours_reports
         SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    END IF;
  ELSE
    IF v_row.status = 'approving' THEN
      -- Only a taken-over report whose claim has lapsed too: a live claim may
      -- be writing the day right now.
      IF v_row.taken_over_at IS NULL OR v_row.decided_at >= v_now - interval '2 minutes' THEN
        RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS: the report is being approved'
          USING ERRCODE = 'lock_not_available';
      END IF;
      -- And only when its day is not in the calendar as reported: a lapsed
      -- claim may have registered it, and a rejected report never keeps a day.
      IF public.worked_hours_report_day_registered(v_row) THEN
        RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED: the reported day is in the calendar; approve it once its date can be written'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v_row.status <> 'pending' THEN
      RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.employee_worked_hours_reports
       SET status = 'rejected', decided_by = p_actor, decided_at = v_now, decision_note = NULLIF(btrim(p_note), '')
     WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'employee_id', v_row.employee_id,
    'work_date', v_row.work_date,
    'hours', v_row.hours,
    'start_time', v_row.start_time,
    'end_time', v_row.end_time,
    'shifts', v_row.shifts,
    'note', v_row.note,
    'status', v_row.status,
    'decided_at', v_row.decided_at,
    'took_over', v_row.taken_over_at IS NOT NULL
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
