-- Employees report tillägg (restid, mattillägg and other pay on a company pay
-- type) through their own login, and the employer approves them in the
-- payroll calendar, as absence (20261207003000) and worked hours
-- (20261209233617). An approved report becomes a row of the pay-input
-- register (salary_pay_inputs, 20261211130000), which the salary run whose
-- avvikelseperiod holds its date pays through the pay type.
-- pg-test: tests/pg/employee-pay-input-reports.pg.test.ts
--
-- WHAT CHANGES
-- ------------
-- 1. salary_pay_types.employee_reportable: the employer opens a pay type for
--    employees to report. Only a pay type on a line type an employee may
--    report (today 'other', the taxable pay the run treats as Övrigt) and
--    with a default price above zero: the report gives a quantity, and the
--    run prices it at the pay type's price. lib/salary/pay-type-item-types.ts
--    (EMPLOYEE_REPORTABLE_ITEM_TYPES) holds the list the app reads; this
--    constraint is the database's copy.
-- 2. employee_pay_input_reports: one quantity on one date of one pay type an
--    employee reports through their live employee_logins link, with a note,
--    and the employer's decision. Approving writes the pay input through the
--    app's pay-input command (register locks and run invalidation apply),
--    with source 'anstalld' and the report id as external_ref, so a retry
--    converges on the same row; the report row is kept whatever the
--    decision. A guard keeps what the employee reported unchanged and allows
--    only the status steps below. A report is for a day of the employment
--    (worked_hours_day_in_employment, the one definition) and for a pay type
--    of the company that is open to employees and switched on.
-- 3. decide_employee_pay_input_report(): the one way a report is decided,
--    server only, with the steps of decide_employee_worked_hours_report:
--    'claim', 'approve', 'release', 'reject', a lapsed claim taken over and
--    never released, and never by the person who reported it.
-- 4. salary_pay_inputs_report_claim_held(): a trigger on salary_pay_inputs
--    that lets an approval's write of the row through only while its claim
--    is still the report's and has not lapsed, named in the request header
--    x-accounted-pay-input-claim (read by request_report_claim,
--    20261210031523). Writes without the header are not touched.
--
-- RLS: members of the company read the table. Nobody's session writes it:
-- the employee's reads and writes go through the server's employment routes
-- on the service role, pinned to the link found from the signed-in user id,
-- and the employer's decision goes through the function above.

-- =============================================================================
-- 1. salary_pay_types.employee_reportable
-- =============================================================================
-- salary_pay_types is a short list per company and every row gets false, so
-- the check holds at once; the lock is still bounded.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_pay_types
    ADD COLUMN employee_reportable boolean NOT NULL DEFAULT false;
  ALTER TABLE public.salary_pay_types
    ADD CONSTRAINT salary_pay_types_employee_reportable_check CHECK (
      NOT employee_reportable
      OR (item_type IN ('other') AND default_unit_price IS NOT NULL AND default_unit_price > 0)
    );
END;
$$;

COMMENT ON COLUMN public.salary_pay_types.employee_reportable IS
  'Employees may report quantities of this pay type through their own login (employee_pay_input_reports). Only a pay type on a line type an employee may report, with a default price above zero.';

-- =============================================================================
-- 2. employee_pay_input_reports
-- =============================================================================
CREATE TABLE public.employee_pay_input_reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL,
  login_id      uuid NOT NULL,
  requested_by  uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  pay_type_id   uuid NOT NULL,
  input_date    date NOT NULL,
  -- Hours, days or pieces, priced at the pay type's default price by the run.
  quantity      numeric(10, 2) NOT NULL CHECK (quantity > 0 AND quantity <= 10000),
  -- What it was for: the approver's reason to approve, and the underlag.
  note          text NOT NULL CHECK (char_length(btrim(note)) BETWEEN 1 AND 200),
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approving', 'approved', 'rejected', 'withdrawn')),
  decided_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at    timestamptz,
  decision_note text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  -- When an approval claim that had lapsed was first taken over: the lapsed
  -- claim may have written the pay input, so the report is never released.
  taken_over_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees(id, company_id) ON DELETE CASCADE,
  -- The report belongs to the link it was made through, of the same
  -- employee and company.
  FOREIGN KEY (login_id, employee_id, company_id)
    REFERENCES public.employee_logins(id, employee_id, company_id) ON DELETE CASCADE,
  -- A pay type of the same company. Pay types are switched off, never deleted.
  FOREIGN KEY (pay_type_id, company_id)
    REFERENCES public.salary_pay_types(id, company_id),
  -- decided_at is the claim's time while approving, the decision's after.
  CONSTRAINT employee_pay_input_reports_decided
    CHECK ((status IN ('approving', 'approved', 'rejected')) = (decided_at IS NOT NULL)),
  CONSTRAINT employee_pay_input_reports_taken_over_kept
    CHECK (taken_over_at IS NULL OR status IN ('approving', 'approved', 'rejected'))
);

COMMENT ON TABLE public.employee_pay_input_reports IS
  'A quantity of a pay type (restid, mattillägg) an employee reported through their own login for one date, waiting for or carrying the employer''s decision. Approving writes salary_pay_inputs (source anstalld, external_ref the report id); the report row is kept.';

CREATE INDEX idx_employee_pay_input_reports_company_status
  ON public.employee_pay_input_reports (company_id, status);
CREATE INDEX idx_employee_pay_input_reports_login
  ON public.employee_pay_input_reports (login_id, created_at DESC);
-- The employee's own list (newest date first, the first 100) walks this in
-- order; it also serves the cascade from employees.
CREATE INDEX idx_employee_pay_input_reports_employee
  ON public.employee_pay_input_reports (employee_id, input_date DESC, created_at DESC);
CREATE INDEX idx_employee_pay_input_reports_pay_type
  ON public.employee_pay_input_reports (pay_type_id);

ALTER TABLE public.employee_pay_input_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY employee_pay_input_reports_select_members ON public.employee_pay_input_reports
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- Created and withdrawn by the server for the employee, decided through
-- decide_employee_pay_input_report (service role). No session writes a row.
GRANT SELECT ON TABLE public.employee_pay_input_reports TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.employee_pay_input_reports TO service_role;
-- no-grant: anon on public.employee_pay_input_reports (payroll records of a company: never public)

CREATE FUNCTION public.employee_pay_input_reports_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.login_id IS DISTINCT FROM OLD.login_id
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.pay_type_id IS DISTINCT FROM OLD.pay_type_id
     OR NEW.input_date IS DISTINCT FROM OLD.input_date
     OR NEW.quantity IS DISTINCT FROM OLD.quantity
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_IMMUTABLE: what the employee reported does not change'
      USING ERRCODE = 'check_violation';
  END IF;

  -- No person's session decides a report: the server does, through
  -- decide_employee_pay_input_report (sessions hold no UPDATE grant either).
  IF public.jwt_caller_is_end_user() THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED: a report is decided by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    -- Only a lapsed approval claim is taken again (a new approver and time).
    IF OLD.status <> 'approving'
       AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by
            OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
            OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
            OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at) THEN
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED: a decision is made once, with its status'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- pending -> approving (claimed), rejected or withdrawn;
  -- approving -> approved (the pay input is written) or pending (released);
  -- approving -> rejected only after a takeover (decide_employee_pay_input_report
  -- has found the pay input not in the register as reported).
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('approving', 'rejected', 'withdrawn'))
    OR (OLD.status = 'approving' AND NEW.status IN ('approved', 'pending'))
    OR (OLD.status = 'approving' AND NEW.status = 'rejected' AND OLD.taken_over_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED: the report is already %', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER employee_pay_input_reports_guard
  BEFORE UPDATE ON public.employee_pay_input_reports
  FOR EACH ROW EXECUTE FUNCTION public.employee_pay_input_reports_guard();

-- A new report is for a day of the employment (the one definition,
-- worked_hours_day_in_employment) and for a pay type of the company that is
-- switched on and open to employees. input_date and pay_type_id never change
-- (the guard above), so INSERT only.
CREATE FUNCTION public.employee_pay_input_reports_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT public.worked_hours_day_in_employment(NEW.company_id, NEW.employee_id, NEW.input_date) THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_OUTSIDE_EMPLOYMENT: % is not a day of the employment', NEW.input_date
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.salary_pay_types p
     WHERE p.id = NEW.pay_type_id
       AND p.company_id = NEW.company_id
       AND p.is_active
       AND p.employee_reportable
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED: the pay type is not open to employees'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER employee_pay_input_reports_on_insert
  BEFORE INSERT ON public.employee_pay_input_reports
  FOR EACH ROW EXECUTE FUNCTION public.employee_pay_input_reports_on_insert();

-- The table-level writer guard (20260902093000), as on every company table.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.employee_pay_input_reports
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_employee_pay_input_reports
  BEFORE UPDATE ON public.employee_pay_input_reports
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_employee_pay_input_reports
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_pay_input_reports
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- Whether the report's pay input is in the register as reported: the row an
-- approval writes (source anstalld, external_ref the report id) with the
-- reported quantity. The one definition, asked when a taken-over report is
-- rejected and when a claim is released (decide_employee_pay_input_report).
CREATE FUNCTION public.pay_input_report_registered(p_report public.employee_pay_input_reports)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.salary_pay_inputs i
     WHERE i.company_id = p_report.company_id
       AND i.employee_id = p_report.employee_id
       AND i.pay_type_id = p_report.pay_type_id
       AND i.input_date = p_report.input_date
       AND i.source = 'anstalld'
       AND i.external_ref = p_report.id::text
       AND i.quantity = p_report.quantity
  );
$$;

REVOKE ALL ON FUNCTION public.pay_input_report_registered(public.employee_pay_input_reports) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pay_input_report_registered(public.employee_pay_input_reports) TO service_role;

-- =============================================================================
-- 3. decide_employee_pay_input_report()
-- =============================================================================
-- p_actor is the person deciding: the server calls this on the service role
-- after its own write gate, and the function asks again that the person is
-- an owner, admin or member of the company. p_claimed_at is the claim's
-- time, returned by 'claim' and handed back by 'approve' and 'release', so a
-- step acts only on the claim it was given.
CREATE FUNCTION public.decide_employee_pay_input_report(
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
  v_row  public.employee_pay_input_reports%ROWTYPE;
  v_code text;
  v_now  timestamptz := clock_timestamp();
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN: decide_employee_pay_input_report is called by the server only'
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
    FROM public.employee_pay_input_reports
   WHERE id = p_report_id
     AND company_id = p_company_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND: report % not found', p_report_id
      USING ERRCODE = 'no_data_found';
  END IF;
  -- An employee who also writes in the company does not approve or reject
  -- what they reported themselves: someone else does. They withdraw a
  -- waiting report through their own employee door instead.
  IF v_row.requested_by = p_actor THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_OWN: the person who reported it does not decide it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_action = 'claim' THEN
    -- A waiting report is approved only for a day of the employment: the
    -- employer may have set the end date, or moved the start, after the
    -- report was made. Then it can be rejected. A takeover goes on with an
    -- approval already under way, so the report never gets stuck approving.
    IF v_row.status = 'pending'
       AND NOT public.worked_hours_day_in_employment(v_row.company_id, v_row.employee_id, v_row.input_date) THEN
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_DAY_NOT_EMPLOYED: % is not a day of the employment', v_row.input_date
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_row.status = 'pending' THEN
      UPDATE public.employee_pay_input_reports
         SET status = 'approving', decided_by = p_actor, decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.status = 'approving' AND v_row.decided_at < v_now - interval '2 minutes' THEN
      -- A lapsed claim: its server may have written the pay input before it
      -- stopped, so this claim is a takeover and is never released.
      UPDATE public.employee_pay_input_reports
         SET decided_by = p_actor,
             decided_at = v_now,
             decision_note = NULL,
             taken_over_at = COALESCE(v_row.taken_over_at, v_now)
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.status = 'approving' THEN
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS: the report is being approved'
        USING ERRCODE = 'lock_not_available';
    ELSE
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_action IN ('approve', 'release') THEN
    IF v_row.status <> 'approving'
       OR v_row.decided_by IS DISTINCT FROM p_actor
       OR p_claimed_at IS NULL
       OR v_row.decided_at IS DISTINCT FROM p_claimed_at THEN
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS: the claim is no longer this one'
        USING ERRCODE = 'lock_not_available';
    END IF;
    IF p_action = 'approve' THEN
      UPDATE public.employee_pay_input_reports
         SET status = 'approved', decided_at = v_now, decision_note = NULLIF(btrim(p_note), '')
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.taken_over_at IS NOT NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS: a claim that took over a lapsed one is not released'
        USING ERRCODE = 'lock_not_available';
    ELSIF public.pay_input_report_registered(v_row) THEN
      -- A write of this claim still under way when the server read the
      -- register can have written the row since (the row lock above waits for
      -- a write that holds the report): a report whose pay input is there is
      -- approved, never sent back to wait, where it could be rejected.
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_REGISTERED: the reported pay input is in the register; approve the report'
        USING ERRCODE = 'check_violation';
    ELSE
      UPDATE public.employee_pay_input_reports
         SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    END IF;
  ELSE
    IF v_row.status = 'approving' THEN
      -- Only a taken-over report whose claim has lapsed too: a live claim may
      -- be writing the pay input right now.
      IF v_row.taken_over_at IS NULL OR v_row.decided_at >= v_now - interval '2 minutes' THEN
        RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS: the report is being approved'
          USING ERRCODE = 'lock_not_available';
      END IF;
      -- And only when its pay input is not in the register as reported: a
      -- lapsed claim may have written it, and a rejected report keeps none.
      IF public.pay_input_report_registered(v_row) THEN
        RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_REGISTERED: the reported pay input is in the register; approve it once its date can be written'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v_row.status <> 'pending' THEN
      RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.employee_pay_input_reports
       SET status = 'rejected', decided_by = p_actor, decided_at = v_now, decision_note = NULLIF(btrim(p_note), '')
     WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  SELECT p.code INTO v_code FROM public.salary_pay_types p WHERE p.id = v_row.pay_type_id;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'employee_id', v_row.employee_id,
    'pay_type_id', v_row.pay_type_id,
    'pay_type_code', v_code,
    'input_date', v_row.input_date,
    'quantity', v_row.quantity,
    'note', v_row.note,
    'status', v_row.status,
    'decided_at', v_row.decided_at,
    'took_over', v_row.taken_over_at IS NOT NULL
  );
END;
$function$;

COMMENT ON FUNCTION public.decide_employee_pay_input_report(uuid, uuid, uuid, text, timestamptz, text) IS
  'Decides an employee''s pay-input report under a row lock, server only: claim (pending -> approving, or a lapsed claim taken over), approve (approving -> approved, once the pay input is written), release (approving -> pending, never after a takeover nor with the pay input in the register), reject (pending -> rejected; a taken-over report whose claim lapsed and whose pay input is not in the register as reported too). The person who reported it decides none of these. took_over in the answer: the claim took over a lapsed one.';

REVOKE ALL ON FUNCTION public.decide_employee_pay_input_report(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_pay_input_report(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

-- =============================================================================
-- 4. An approved pay input is written only while the approval's claim is held
-- =============================================================================
-- An approval writes the pay input on the member's own session, between
-- 'claim' and 'approve' (lib/salary/pay-input-reports.ts). That upsert names
-- its claim in the header x-accounted-pay-input-claim. Under a share lock on
-- the report, the row goes through only while that claim is the report's and
-- has not lapsed (approving, claimed at that time and less than two minutes
-- ago), and only as the report's own row: its employee, pay type and date,
-- source anstalld and the report id as external_ref. A write that arrives
-- after the claim lapsed, or after a colleague took it over or rejected the
-- report, is refused in its own transaction, however long the request
-- stalled. decide_employee_pay_input_report locks the report FOR UPDATE, so
-- it waits for a write holding the share lock, and a reject then sees the
-- row. A write without the header (the API, the file import, the Löneunderlag
-- page) is not touched; the header only ever narrows its own request's write.
CREATE FUNCTION public.salary_pay_inputs_report_claim_held()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_report_id  uuid;
  v_claimed_at timestamptz;
BEGIN
  SELECT c.report_id, c.claimed_at INTO v_report_id, v_claimed_at
    FROM public.request_report_claim('x-accounted-pay-input-claim') c;
  IF v_report_id IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM 1
    FROM public.employee_pay_input_reports r
   WHERE r.id = v_report_id
     AND r.company_id = NEW.company_id
     AND r.employee_id = NEW.employee_id
     AND r.pay_type_id = NEW.pay_type_id
     AND r.input_date = NEW.input_date
     AND NEW.source = 'anstalld'
     AND NEW.external_ref = r.id::text
     AND r.status = 'approving'
     AND r.decided_at = v_claimed_at
     -- Not lapsed either: past the two minutes, decide_employee_pay_input_report
     -- lets a colleague take the claim over, and this write may be the stalled one.
     AND r.decided_at >= clock_timestamp() - interval '2 minutes'
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_PAY_INPUT_REPORT_CLAIM_LOST: the approval''s claim on the report is no longer held'
      USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN NEW;
END;
$$;

-- Postgres checks EXECUTE on a trigger function only at CREATE TRIGGER
-- (20261028041247): nothing calls it directly.
REVOKE ALL ON FUNCTION public.salary_pay_inputs_report_claim_held() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER salary_pay_inputs_report_claim_held
  BEFORE INSERT OR UPDATE ON public.salary_pay_inputs
  FOR EACH ROW EXECUTE FUNCTION public.salary_pay_inputs_report_claim_held();

NOTIFY pgrst, 'reload schema';
