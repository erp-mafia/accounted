-- A taken-over absence report none of whose days were ever registered can
-- be rejected.
-- pg-test: tests/pg/employee-absence-logins.pg.test.ts
--
-- WHAT HAPPENED
-- -------------
-- Since 20261207140000 a claim that takes over a lapsed one is never
-- released: the lapsed claim may have registered the days. When the
-- takeover's own write is refused (a run has read the dates) and the days
-- are not all in the calendar, the report stays approving. Nothing could
-- end it then: 'reject' takes a pending report only, so a report whose days
-- were never written waited until its dates opened.
--
-- WHAT CHANGES
-- ------------
-- 'reject' also takes a taken-over report (approving, taken_over_at set)
-- when, under the row lock:
--   * its current claim has lapsed too (two minutes), so no approval is
--     writing its days right now, and
--   * none of its days is in salary_absence_days: no row of the employee
--     with the report's type on any date of its range.
-- It becomes rejected as a pending report does (decided_by, decided_at, the
-- note). When any of its days is there the reject is refused with
-- EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED: approving it again once the
-- dates open is the way out. A live claim answers
-- EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS as before.
--
-- The CHECK employee_absence_requests_taken_over_kept now allows rejected,
-- and the table guard allows approving -> rejected for a taken-over report
-- only. Everything else is as in 20261207140000.

-- =============================================================================
-- 1. A taken-over report may end rejected
-- =============================================================================
-- The table is two days old and small.
ALTER TABLE public.employee_absence_requests
  DROP CONSTRAINT employee_absence_requests_taken_over_kept,
  ADD CONSTRAINT employee_absence_requests_taken_over_kept
    CHECK (taken_over_at IS NULL OR status IN ('approving', 'approved', 'rejected'));

COMMENT ON COLUMN public.employee_absence_requests.taken_over_at IS
  'When an approval claim that had lapsed was first taken over. The lapsed claim may have registered the days, so from then on the request is approved, stays approving, or is rejected once none of its days is in the calendar: never released to pending.';

-- =============================================================================
-- 2. The table guard: approving -> rejected after a takeover
-- =============================================================================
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
  -- approving -> approved (the days are registered) or pending (released);
  -- approving -> rejected only after a takeover (decide_employee_absence_request
  -- has found none of the report's days in the calendar).
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('approving', 'rejected', 'withdrawn'))
    OR (OLD.status = 'approving' AND NEW.status IN ('approved', 'pending'))
    OR (OLD.status = 'approving' AND NEW.status = 'rejected' AND OLD.taken_over_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: the request is already %', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

-- =============================================================================
-- 3. decide_employee_absence_request(): reject a taken-over report with no days
-- =============================================================================
CREATE OR REPLACE FUNCTION public.decide_employee_absence_request(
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
    IF v_row.status = 'pending' THEN
      UPDATE public.employee_absence_requests
         SET status = 'approving', decided_by = p_actor, decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_row.status = 'approving' AND v_row.decided_at < v_now - interval '2 minutes' THEN
      -- A lapsed claim: its server may have registered the days before it
      -- stopped, so this claim is a takeover and is never released.
      UPDATE public.employee_absence_requests
         SET decided_by = p_actor,
             decided_at = v_now,
             decision_note = NULL,
             taken_over_at = COALESCE(v_row.taken_over_at, v_now)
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
    ELSIF v_row.taken_over_at IS NOT NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: a claim that took over a lapsed one is not released'
        USING ERRCODE = 'lock_not_available';
    ELSE
      UPDATE public.employee_absence_requests
         SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    END IF;
  ELSE
    IF v_row.status = 'approving' THEN
      -- Only a taken-over report whose claim has lapsed too: a live claim may
      -- be writing the days right now.
      IF v_row.taken_over_at IS NULL OR v_row.decided_at >= v_now - interval '2 minutes' THEN
        RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: the request is being approved'
          USING ERRCODE = 'lock_not_available';
      END IF;
      -- And only when none of its days is in the calendar: a lapsed claim may
      -- have registered them, and a rejected report never keeps days.
      IF EXISTS (
        SELECT 1
          FROM public.salary_absence_days d
         WHERE d.company_id = v_row.company_id
           AND d.employee_id = v_row.employee_id
           AND d.absence_type = v_row.absence_type
           AND d.absence_date BETWEEN v_row.date_from AND v_row.date_to
      ) THEN
        RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED: days of the request are in the calendar; approve it once its dates can be written'
          USING ERRCODE = 'check_violation';
      END IF;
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
    'decided_at', v_row.decided_at,
    'took_over', v_row.taken_over_at IS NOT NULL
  );
END;
$function$;

COMMENT ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text) IS
  'Decides an employee''s absence report under a row lock, server only: claim (pending -> approving, or a lapsed claim taken over), approve (approving -> approved, once the days are registered), release (approving -> pending, never after a takeover), reject (pending -> rejected; a taken-over report whose claim lapsed and none of whose days is in the calendar too). A withdraw or a reject never reaches a live approval. took_over in the answer: the claim took over a lapsed one.';

REVOKE ALL ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
