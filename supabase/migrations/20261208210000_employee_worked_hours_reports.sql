-- Employees report the hours they worked through their own login, and the
-- employer approves them in the payroll calendar, as absence (20261207003000).
-- pg-test: tests/pg/employee-worked-hours-reports.pg.test.ts
--
-- WHAT CHANGES
-- ------------
-- 1. employee_worked_hours_reports: one day an employee reports through their
--    live employee_logins link (the date, the hours, optionally the shift's
--    start and end, a note) and the employer's decision. Approving writes
--    salary_worked_days through the app's worked-days service (register locks
--    and run invalidation apply), the calendar's own path; the report row is
--    kept whatever the decision. A guard keeps what the employee reported
--    unchanged and allows only the status steps below. One waiting report per
--    employee and day: a second one for the same day is refused until the
--    first is withdrawn or decided.
-- 2. decide_employee_worked_hours_report(): the one way a report is decided,
--    server only, with the steps of decide_employee_absence_request as it
--    stands after 20261207170000: 'claim' (pending -> approving, or a lapsed
--    claim taken over), 'approve' once the day is registered, 'release'
--    (approving -> pending, never after a takeover), 'reject' (a pending
--    report; a taken-over report too once its claim has lapsed and its day is
--    not in the calendar as reported).
--
-- RLS: members of the company read the table. Nobody's session writes it:
-- the employee's reads and writes go through the server's employment routes
-- on the service role, pinned to the link found from the signed-in user id,
-- and the employer's decision goes through the function above.

-- =============================================================================
-- 1. employee_worked_hours_reports
-- =============================================================================
CREATE TABLE public.employee_worked_hours_reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL,
  login_id      uuid NOT NULL,
  requested_by  uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  work_date     date NOT NULL,
  -- The range salary_worked_days.hours allows.
  hours         numeric(5, 2) NOT NULL CHECK (hours > 0 AND hours <= 24),
  -- The shift, for the shift-premium rules; both or neither, as in the calendar.
  start_time    time,
  end_time      time,
  note          text CHECK (note IS NULL OR char_length(note) <= 500),
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approving', 'approved', 'rejected', 'withdrawn')),
  decided_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at    timestamptz,
  decision_note text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  -- When an approval claim that had lapsed was first taken over: the lapsed
  -- claim may have registered the day, so the report is never released.
  taken_over_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees(id, company_id) ON DELETE CASCADE,
  -- The report belongs to the link it was made through, of the same
  -- employee and company.
  FOREIGN KEY (login_id, employee_id, company_id)
    REFERENCES public.employee_logins(id, employee_id, company_id) ON DELETE CASCADE,
  CONSTRAINT employee_worked_hours_reports_shift_pair
    CHECK ((start_time IS NULL) = (end_time IS NULL)),
  -- decided_at is the claim's time while approving, the decision's after.
  CONSTRAINT employee_worked_hours_reports_decided
    CHECK ((status IN ('approving', 'approved', 'rejected')) = (decided_at IS NOT NULL)),
  CONSTRAINT employee_worked_hours_reports_taken_over_kept
    CHECK (taken_over_at IS NULL OR status IN ('approving', 'approved', 'rejected'))
);

COMMENT ON TABLE public.employee_worked_hours_reports IS
  'Hours an employee reported through their own login for one day, waiting for or carrying the employer''s decision. Approving writes salary_worked_days; the report row is kept.';

-- One report waiting per employee and day: approving two would overwrite
-- one with the other in the calendar.
CREATE UNIQUE INDEX employee_worked_hours_reports_one_open_per_day
  ON public.employee_worked_hours_reports (employee_id, work_date)
  WHERE status IN ('pending', 'approving');
CREATE INDEX idx_employee_worked_hours_reports_company_status
  ON public.employee_worked_hours_reports (company_id, status);
CREATE INDEX idx_employee_worked_hours_reports_login
  ON public.employee_worked_hours_reports (login_id, created_at DESC);

ALTER TABLE public.employee_worked_hours_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY employee_worked_hours_reports_select_members ON public.employee_worked_hours_reports
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- Created and withdrawn by the server for the employee, decided through
-- decide_employee_worked_hours_report (service role). No session writes a row.
GRANT SELECT ON TABLE public.employee_worked_hours_reports TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.employee_worked_hours_reports TO service_role;
-- no-grant: anon on public.employee_worked_hours_reports (payroll records of a company: never public)

CREATE FUNCTION public.employee_worked_hours_reports_guard()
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

CREATE TRIGGER employee_worked_hours_reports_guard
  BEFORE UPDATE ON public.employee_worked_hours_reports
  FOR EACH ROW EXECUTE FUNCTION public.employee_worked_hours_reports_guard();

-- The table-level writer guard (20260902093000), as on every company table.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.employee_worked_hours_reports
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_employee_worked_hours_reports
  BEFORE UPDATE ON public.employee_worked_hours_reports
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_employee_worked_hours_reports
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_worked_hours_reports
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- =============================================================================
-- 2. decide_employee_worked_hours_report()
-- =============================================================================
-- p_actor is the person deciding: the server calls this on the service role
-- after its own write gate, and the function asks again that the person is
-- an owner, admin or member of the company. p_claimed_at is the claim's
-- time, returned by 'claim' and handed back by 'approve' and 'release', so a
-- step acts only on the claim it was given.
CREATE FUNCTION public.decide_employee_worked_hours_report(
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

  IF p_action = 'claim' THEN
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
      -- A report without times keeps the day's stored times when approved,
      -- so then the hours alone say whether the day is the reported one.
      IF EXISTS (
        SELECT 1
          FROM public.salary_worked_days d
         WHERE d.company_id = v_row.company_id
           AND d.employee_id = v_row.employee_id
           AND d.work_date = v_row.work_date
           AND d.hours = v_row.hours
           AND (
             v_row.start_time IS NULL
             OR (d.start_time = v_row.start_time AND d.end_time = v_row.end_time)
           )
      ) THEN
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
    'note', v_row.note,
    'status', v_row.status,
    'decided_at', v_row.decided_at,
    'took_over', v_row.taken_over_at IS NOT NULL
  );
END;
$function$;

COMMENT ON FUNCTION public.decide_employee_worked_hours_report(uuid, uuid, uuid, text, timestamptz, text) IS
  'Decides an employee''s worked-hours report under a row lock, server only: claim (pending -> approving, or a lapsed claim taken over), approve (approving -> approved, once the day is registered), release (approving -> pending, never after a takeover), reject (pending -> rejected; a taken-over report whose claim lapsed and whose day is not in the calendar as reported too). took_over in the answer: the claim took over a lapsed one.';

REVOKE ALL ON FUNCTION public.decide_employee_worked_hours_report(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_worked_hours_report(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
