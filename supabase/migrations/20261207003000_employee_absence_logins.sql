-- Employees sign in and report their own absence (frånvaro), which waits for
-- the employer's approval in the payroll calendar.
-- pg-test: tests/pg/employee-absence-logins.pg.test.ts
--
-- WHO THE EMPLOYEE IS
-- -------------------
-- Never a company member. No company_members row is made for them, so
-- user_company_ids(), current_user_can_write(), caller_can_write_company()
-- and every policy and definer function built on membership refuse them
-- exactly as they refuse a stranger: nothing of the company is readable or
-- writable through their own session. A role inside company_members would
-- instead have to be left out by name of every membership check written
-- before and after it.
--
-- WHAT CHANGES
-- ------------
-- 1. employee_logins: one auth user linked to one employees row. The
--    employer's invite makes the row with a single-use, hashed, expiring
--    token (the raw token lives only in the mail); accepting it sets user_id
--    and clears the token; revoking sets revoked_at. At most one live link
--    per employee, and per (company, user).
-- 2. employee_absence_requests: what the employee reported (a date range, a
--    type from the payroll calendar's set, hours, a note) and the employer's
--    decision. Approving writes salary_absence_days through the app's absence
--    service (register locks and late days apply); the request row is kept
--    whatever the decision. A guard keeps what the employee reported
--    unchanged and allows only the status steps below.
-- 3. decide_employee_absence_request(): the one way a request is decided,
--    server only. It locks the request and checks that the deciding person
--    writes in the company. Approving is two steps around the days the app
--    writes: 'claim' (pending -> approving), then 'approve' (approving ->
--    approved) once the days are registered, or 'release' (approving ->
--    pending) when they could not be. While a request is approving, neither a
--    withdraw nor a reject reaches it, so a request that is not approved never
--    keeps days. A claim lapses after two minutes, so one whose server died
--    mid-way can be approved again. 'reject' takes a pending request only.
-- 4. caller_has_employee_login(): whether the caller holds a live link to an
--    active employee, so the middleware can send an employee with no company
--    to /anstalld instead of onboarding. One boolean about the caller.
-- 5. An employee made inactive (the soft delete every door uses) loses their
--    login: a trigger on employees revokes the live link, whoever writes.
--
-- RLS: members of the company read both tables. Nobody's session writes
-- them: the employer's decision goes through the function above, and there
-- is NO policy for the employee, whose reads and writes go through the
-- server's employment routes on the service role, pinned to the link found
-- from the signed-in user id.

-- =============================================================================
-- 1. employee_logins
-- =============================================================================
CREATE TABLE public.employee_logins (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id      uuid NOT NULL,
  -- The address the invite went to (the employee's email at the time). The
  -- account that accepts must sign in with it.
  email            text NOT NULL CHECK (email <> '' AND email = lower(btrim(email))),
  -- The employee's own account, set when the invite is accepted.
  user_id          uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  invited_by       uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- SHA-256 of the raw invite token; cleared once accepted or revoked.
  token_hash       text,
  token_expires_at timestamptz,
  accepted_at      timestamptz,
  revoked_at       timestamptz,
  revoked_by       uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  -- When the last invite mail for this link was issued: the resend cooldown.
  invite_sent_at   timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees(id, company_id) ON DELETE CASCADE,
  -- Target of the requests' binding below.
  CONSTRAINT employee_logins_id_employee_company_key UNIQUE (id, employee_id, company_id),
  CONSTRAINT employee_logins_accepted_has_user CHECK ((accepted_at IS NULL) = (user_id IS NULL)),
  CONSTRAINT employee_logins_token_pair CHECK ((token_hash IS NULL) = (token_expires_at IS NULL)),
  CONSTRAINT employee_logins_token_only_while_open
    CHECK (token_hash IS NULL OR (accepted_at IS NULL AND revoked_at IS NULL)),
  CONSTRAINT employee_logins_revoked_by_needs_revoked
    CHECK (revoked_by IS NULL OR revoked_at IS NOT NULL)
);

COMMENT ON TABLE public.employee_logins IS
  'An employee''s own login for reporting absence: one auth user linked to one employees row. Never a company membership; read by the company''s members, written by the server only.';

-- One live link per employee, and one employee per user in a company.
CREATE UNIQUE INDEX employee_logins_one_live_per_employee
  ON public.employee_logins (employee_id)
  WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX employee_logins_one_live_per_user_and_company
  ON public.employee_logins (company_id, user_id)
  WHERE revoked_at IS NULL AND user_id IS NOT NULL;
CREATE UNIQUE INDEX employee_logins_token_hash_key
  ON public.employee_logins (token_hash)
  WHERE token_hash IS NOT NULL;
CREATE INDEX idx_employee_logins_company ON public.employee_logins (company_id);
CREATE INDEX idx_employee_logins_employee_sent
  ON public.employee_logins (employee_id, invite_sent_at DESC);
CREATE INDEX idx_employee_logins_live_user
  ON public.employee_logins (user_id)
  WHERE revoked_at IS NULL AND user_id IS NOT NULL;

ALTER TABLE public.employee_logins ENABLE ROW LEVEL SECURITY;

CREATE POLICY employee_logins_select_members ON public.employee_logins
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- Written only by the server (invite, accept, revoke) after its own gates.
GRANT SELECT ON TABLE public.employee_logins TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.employee_logins TO service_role;
-- no-grant: anon on public.employee_logins (access records of a company: never public)

CREATE TRIGGER set_updated_at_employee_logins
  BEFORE UPDATE ON public.employee_logins
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_employee_logins
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_logins
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- =============================================================================
-- 2. employee_absence_requests
-- =============================================================================
CREATE TABLE public.employee_absence_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL,
  login_id      uuid NOT NULL,
  requested_by  uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  date_from     date NOT NULL,
  date_to       date NOT NULL,
  -- The payroll calendar's types (salary_absence_days_absence_type_check).
  absence_type  text NOT NULL CHECK (absence_type IN (
    'sick',
    'vab',
    'parental',
    'pregnancy',
    'care_relative',
    'study',
    'unpaid_leave',
    'other_leave'
  )),
  -- Null: one scheduled day of the employee, decided when approved.
  hours_per_day numeric(5, 2) CHECK (hours_per_day IS NULL OR (hours_per_day > 0 AND hours_per_day <= 24)),
  note          text CHECK (note IS NULL OR char_length(note) <= 500),
  status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approving', 'approved', 'rejected', 'withdrawn')),
  decided_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at    timestamptz,
  decision_note text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees(id, company_id) ON DELETE CASCADE,
  -- The request belongs to the link it was made through, of the same
  -- employee and company.
  FOREIGN KEY (login_id, employee_id, company_id)
    REFERENCES public.employee_logins(id, employee_id, company_id) ON DELETE CASCADE,
  CONSTRAINT employee_absence_requests_range CHECK (date_to >= date_from),
  -- decided_at is the claim's time while approving, the decision's after.
  CONSTRAINT employee_absence_requests_decided
    CHECK ((status IN ('approving', 'approved', 'rejected')) = (decided_at IS NOT NULL))
);

COMMENT ON TABLE public.employee_absence_requests IS
  'Absence an employee reported through their own login, waiting for or carrying the employer''s decision. Approving writes salary_absence_days; the request row is kept.';

CREATE INDEX idx_employee_absence_requests_company_status
  ON public.employee_absence_requests (company_id, status);
CREATE INDEX idx_employee_absence_requests_employee
  ON public.employee_absence_requests (employee_id, date_from);
CREATE INDEX idx_employee_absence_requests_login
  ON public.employee_absence_requests (login_id, created_at DESC);

ALTER TABLE public.employee_absence_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY employee_absence_requests_select_members ON public.employee_absence_requests
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- Created and withdrawn by the server for the employee, decided through
-- decide_employee_absence_request (service role). No session writes a row.
GRANT SELECT ON TABLE public.employee_absence_requests TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.employee_absence_requests TO service_role;
-- no-grant: anon on public.employee_absence_requests (payroll records of a company: never public)

CREATE OR REPLACE FUNCTION public.employee_absence_requests_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.login_id IS DISTINCT FROM OLD.login_id
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.date_from IS DISTINCT FROM OLD.date_from
     OR NEW.date_to IS DISTINCT FROM OLD.date_to
     OR NEW.absence_type IS DISTINCT FROM OLD.absence_type
     OR NEW.hours_per_day IS DISTINCT FROM OLD.hours_per_day
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_IMMUTABLE: what the employee reported does not change'
      USING ERRCODE = 'check_violation';
  END IF;

  -- No person's session decides a request: the server does, through
  -- decide_employee_absence_request (sessions hold no UPDATE grant either).
  IF public.jwt_caller_is_end_user() THEN
    RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: a request is decided by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    -- Only a lapsed approval claim is taken again (a new approver and time).
    IF OLD.status <> 'approving'
       AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by
            OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
            OR NEW.decision_note IS DISTINCT FROM OLD.decision_note) THEN
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: a decision is made once, with its status'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- pending -> approving (claimed), rejected or withdrawn;
  -- approving -> approved (the days are registered) or pending (released).
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('approving', 'rejected', 'withdrawn'))
    OR (OLD.status = 'approving' AND NEW.status IN ('approved', 'pending'))
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: the request is already %', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER employee_absence_requests_guard
  BEFORE UPDATE ON public.employee_absence_requests
  FOR EACH ROW EXECUTE FUNCTION public.employee_absence_requests_guard();

-- The table-level writer guard (20260902093000), as on every company table.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.employee_absence_requests
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_employee_absence_requests
  BEFORE UPDATE ON public.employee_absence_requests
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_employee_absence_requests
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_absence_requests
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- =============================================================================
-- 3. decide_employee_absence_request()
-- =============================================================================
-- p_actor is the person deciding: the server calls this on the service role
-- after its own write gate, and the function asks again that the person is
-- an owner, admin or member of the company. p_claimed_at is the claim's
-- time, returned by 'claim' and handed back by 'approve' and 'release', so a
-- step acts only on the claim it was given.
CREATE FUNCTION public.decide_employee_absence_request(
  p_company_id uuid,
  p_request_id uuid,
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
  v_row public.employee_absence_requests%ROWTYPE;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN: decide_employee_absence_request is called by the server only'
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
    FROM public.employee_absence_requests
   WHERE id = p_request_id
     AND company_id = p_company_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND: request % not found', p_request_id
      USING ERRCODE = 'no_data_found';
  END IF;

  IF p_action = 'claim' THEN
    IF v_row.status = 'pending'
       OR (v_row.status = 'approving' AND v_row.decided_at < v_now - interval '2 minutes') THEN
      UPDATE public.employee_absence_requests
         SET status = 'approving', decided_by = p_actor, decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.status = 'approving' THEN
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: the request is being approved'
        USING ERRCODE = 'lock_not_available';
    ELSE
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: the request is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_action IN ('approve', 'release') THEN
    IF v_row.status <> 'approving'
       OR v_row.decided_by IS DISTINCT FROM p_actor
       OR p_claimed_at IS NULL
       OR v_row.decided_at IS DISTINCT FROM p_claimed_at THEN
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: the claim is no longer this one'
        USING ERRCODE = 'lock_not_available';
    END IF;
    IF p_action = 'approve' THEN
      UPDATE public.employee_absence_requests
         SET status = 'approved', decided_at = v_now, decision_note = NULLIF(btrim(p_note), '')
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSE
      UPDATE public.employee_absence_requests
         SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    END IF;
  ELSE
    IF v_row.status = 'approving' THEN
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: the request is being approved'
        USING ERRCODE = 'lock_not_available';
    ELSIF v_row.status <> 'pending' THEN
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: the request is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.employee_absence_requests
       SET status = 'rejected', decided_by = p_actor, decided_at = v_now, decision_note = NULLIF(btrim(p_note), '')
     WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'employee_id', v_row.employee_id,
    'date_from', v_row.date_from,
    'date_to', v_row.date_to,
    'absence_type', v_row.absence_type,
    'hours_per_day', v_row.hours_per_day,
    'note', v_row.note,
    'status', v_row.status,
    'decided_at', v_row.decided_at
  );
END;
$function$;

COMMENT ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text) IS
  'Decides an employee''s absence report under a row lock, server only: claim (pending -> approving), approve (approving -> approved, once the days are registered), release (approving -> pending), reject (pending -> rejected). A withdraw or a reject never reaches a request being approved.';

REVOKE ALL ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

-- =============================================================================
-- 4. caller_has_employee_login()
-- =============================================================================
CREATE FUNCTION public.caller_has_employee_login()
  RETURNS boolean
  LANGUAGE sql
  STABLE SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.employee_logins l
    JOIN public.companies c ON c.id = l.company_id
    JOIN public.employees e ON e.id = l.employee_id AND e.company_id = l.company_id
    WHERE l.user_id = auth.uid()
      AND l.accepted_at IS NOT NULL
      AND l.revoked_at IS NULL
      AND c.archived_at IS NULL
      AND e.is_active
  );
$function$;

COMMENT ON FUNCTION public.caller_has_employee_login() IS
  'Whether the caller holds a live employee login (employee_logins) of an active employee in a company that is not archived. One boolean about the caller; read by the middleware to send an employee with no company to /anstalld.';

REVOKE ALL ON FUNCTION public.caller_has_employee_login() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.caller_has_employee_login() TO authenticated, service_role;

-- =============================================================================
-- 5. An inactive employee loses their login
-- =============================================================================
-- Removing an employee is a soft delete (is_active = false, through
-- lib/salary/employee-soft-delete.ts on every door), so the foreign key
-- cascade never fires. This revokes the live link the moment the employee is
-- made inactive, whoever writes the row. SECURITY DEFINER: no person's
-- session may write employee_logins.
CREATE FUNCTION public.revoke_employee_logins_of_inactive_employee()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE public.employee_logins
     SET revoked_at = now(),
         revoked_by = auth.uid(),
         token_hash = NULL,
         token_expires_at = NULL
   WHERE employee_id = NEW.id
     AND company_id = NEW.company_id
     AND revoked_at IS NULL;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.revoke_employee_logins_of_inactive_employee() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_employee_logins_of_inactive_employee() TO authenticated, service_role;

CREATE TRIGGER employees_revoke_employee_logins
  AFTER UPDATE OF is_active ON public.employees
  FOR EACH ROW
  WHEN (OLD.is_active AND NOT NEW.is_active)
  EXECUTE FUNCTION public.revoke_employee_logins_of_inactive_employee();

NOTIFY pgrst, 'reload schema';
