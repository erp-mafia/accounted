-- An approval's claim on an absence report is not released once the reported
-- days are in the calendar, as for worked hours (20261209233617).
-- pg-test: tests/pg/employee-absence-logins.pg.test.ts
--
-- WHAT HAPPENED
-- -------------
-- An approval claims the request, writes the days on the member's own
-- session (upsertAbsenceRange), then approves. When the write's answer was
-- lost (a timeout, a dropped connection) the server could not tell a write
-- that went through from one that did not, and released the claim: the
-- request waited again with its days in the calendar, where it could be
-- rejected and keep them.
--
-- WHAT CHANGES
-- ------------
-- 1. absence_request_days_registered(): whether a request's days are in the
--    calendar as reported, the twin of worked_hours_report_day_registered.
-- 2. decide_employee_absence_request refuses to release a claim while they
--    are (EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED), and the server approves
--    the request instead, as decide_employee_worked_hours_report does.
--    Everything else is the function's newest body, 20261210031523.
--
-- The code production runs until this change's code is live ignores the
-- release's answer: such a request then stays approving until its claim
-- lapses, and is approved again from the list, instead of waiting.

-- =============================================================================
-- 1. absence_request_days_registered(): the reported days are in the calendar
-- =============================================================================
-- The request's type on every weekday of its range, the days an approval
-- writes (upsertAbsenceRange), with the reported hours. A report without
-- hours means one scheduled day of the employee, which the app works out as
-- it writes: there a day counts when it was written since the claim
-- (decided_at), since one registered before may hold any hours.
CREATE FUNCTION public.absence_request_days_registered(p_request public.employee_absence_requests)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT coalesce(bool_and(EXISTS (
           SELECT 1
             FROM public.salary_absence_days d
            WHERE d.company_id = p_request.company_id
              AND d.employee_id = p_request.employee_id
              AND d.absence_type = p_request.absence_type
              AND d.absence_date = weekday::date
              AND CASE
                    WHEN p_request.hours_per_day IS NULL THEN d.updated_at >= p_request.decided_at
                    ELSE d.hours = p_request.hours_per_day
                  END
         )), false)
    FROM generate_series(p_request.date_from::timestamp, p_request.date_to::timestamp, interval '1 day') AS weekday
   WHERE extract(isodow FROM weekday) < 6;
$$;

COMMENT ON FUNCTION public.absence_request_days_registered(public.employee_absence_requests) IS
  'Whether an absence request''s days are in the calendar as reported: its type on every weekday of its range, with the reported hours, or, when it has none, written since the request was claimed. Asked when a claim is released (decide_employee_absence_request).';

-- Called by decide_employee_absence_request only, which runs as its owner.
REVOKE ALL ON FUNCTION public.absence_request_days_registered(public.employee_absence_requests)
  FROM PUBLIC, anon, authenticated, service_role;

-- =============================================================================
-- 2. decide_employee_absence_request(): no release of days that are there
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
  -- An employee who also writes in the company does not approve or reject
  -- their own absence: someone else does. They withdraw a waiting report
  -- through their own employee door instead.
  IF v_row.requested_by = p_actor THEN
    RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_OWN: the person who reported the absence does not decide it'
      USING ERRCODE = 'insufficient_privilege';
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
    ELSIF public.absence_request_days_registered(v_row) THEN
      -- A write of this claim can have registered the days without the server
      -- hearing so, or be under way still (the row lock above waits for a
      -- write that holds the request): a request whose days are there is
      -- approved, never sent back to wait, where it could be rejected.
      RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED: the reported days are in the calendar; approve the request'
        USING ERRCODE = 'check_violation';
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
  'Decides an employee''s absence report under a row lock, server only: claim (pending -> approving, or a lapsed claim taken over), approve (approving -> approved, once the days are registered), release (approving -> pending, never after a takeover nor with the reported days in the calendar), reject (pending -> rejected; a taken-over report whose claim lapsed and none of whose days is in the calendar too). The person who reported the absence decides none of these. A withdraw or a reject never reaches a live approval. took_over in the answer: the claim took over a lapsed one.';

REVOKE ALL ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
