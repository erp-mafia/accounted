-- An approval claim that takes over a lapsed one says so, and is never
-- released back to pending.
-- pg-test: tests/pg/employee-absence-logins.pg.test.ts
--
-- WHAT HAPPENED
-- -------------
-- decide_employee_absence_request (20261207003000) approves in two steps
-- around the days the app writes: 'claim' (pending -> approving), then
-- 'approve' once the days are registered, or 'release' (approving -> pending)
-- when they could not be. A claim lapses after two minutes, so the next
-- approver can take it over. But the lapsed claim may have written the days
-- before its server stopped (or may still be writing them), and the claim
-- that took over could then be refused its own write (a run has since read
-- those dates) and release the request: back in pending it could be rejected
-- or withdrawn while the first claim's days stayed in the calendar.
--
-- WHAT CHANGES
-- ------------
-- 1. employee_absence_requests.taken_over_at: when a lapsed claim was first
--    taken over. A request with it is approving or approved, never pending,
--    rejected or withdrawn again (CHECK).
-- 2. 'claim' on a lapsed claim sets it, and every step answers took_over, so
--    the app knows its claim is a takeover: it approves when the days are in
--    the calendar, and otherwise leaves the request approving and shows the
--    refusal. 'release' refuses a takeover. Nothing else changes: a claim of
--    a pending request, its release, 'approve' and 'reject' work as before.

-- =============================================================================
-- 1. taken_over_at
-- =============================================================================
ALTER TABLE public.employee_absence_requests
  ADD COLUMN taken_over_at timestamptz;

COMMENT ON COLUMN public.employee_absence_requests.taken_over_at IS
  'When an approval claim that had lapsed was first taken over. The lapsed claim may have registered the days, so from then on the request is approved or stays approving: never released to pending.';

-- The table is a day old and small; every existing row has no takeover.
ALTER TABLE public.employee_absence_requests
  ADD CONSTRAINT employee_absence_requests_taken_over_kept
  CHECK (taken_over_at IS NULL OR status IN ('approving', 'approved'));

-- =============================================================================
-- 2. decide_employee_absence_request(): a takeover is never released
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
    'decided_at', v_row.decided_at,
    'took_over', v_row.taken_over_at IS NOT NULL
  );
END;
$function$;

COMMENT ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text) IS
  'Decides an employee''s absence report under a row lock, server only: claim (pending -> approving, or a lapsed claim taken over), approve (approving -> approved, once the days are registered), release (approving -> pending, never after a takeover), reject (pending -> rejected). A withdraw or a reject never reaches a request being approved. took_over in the answer: the claim took over a lapsed one.';

REVOKE ALL ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
