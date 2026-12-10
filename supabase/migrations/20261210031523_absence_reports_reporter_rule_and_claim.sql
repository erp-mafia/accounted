-- Absence reports follow the rules worked-hours reports got in
-- 20261209233617: the person who reported the absence never decides it, and
-- an approval writes its days only while its claim is the request's.
-- pg-test: tests/pg/employee-absence-logins.pg.test.ts
--
-- WHAT HAPPENED
-- -------------
-- 1. decide_employee_absence_request (20261207170000) asks that the person
--    deciding writes in the company, and nothing about who reported. An
--    owner, admin or member who is also employed in the company, with an
--    employee login of their own, could report absence through that login
--    and approve or reject it themselves in the payroll calendar.
-- 2. An approval claims the request, writes the days on the member's own
--    session (upsertAbsenceRange), then approves. Nothing tied that write to
--    the claim: a write that stalled on its way until the claim lapsed, a
--    colleague took the request over and, that claim lapsing too, rejected
--    it (none of its days in the calendar yet) still landed afterwards, and
--    the rejected request's days were in the calendar.
--
-- WHAT CHANGES
-- ------------
-- 1. request_report_claim(): the one reading of a claim a write names in a
--    request header (the report id, one space, the claim's time), taken out
--    of salary_worked_days_report_claim_held (20261209233617), which now
--    reads its header through it and is otherwise unchanged.
-- 2. salary_absence_days_request_claim_held(): the twin of that trigger on
--    salary_absence_days. It lets an approval's write of the days through
--    only while its claim, named in the header x-accounted-absence-claim, is
--    still the request's and has not lapsed, under a share lock on the
--    request, in the write's own transaction. Writes without the header (the
--    calendar, the API, the MCP tools, imports) are not touched.
-- 3. decide_employee_absence_request refuses every step by the person who
--    reported the request (EMPLOYEE_ABSENCE_REQUEST_OWN), as
--    decide_employee_worked_hours_report does. They withdraw a waiting report
--    through their own employee door, or enter the days in the calendar,
--    which they could already do. Everything else is as in 20261207170000.
--
-- The code production runs until this change's code is live sends no absence
-- claim header, so the new trigger lets its writes through as before. It
-- does not know EMPLOYEE_ABSENCE_REQUEST_OWN yet and answers a reporter's
-- decision on their own report with a generic error: closed, not open.

-- =============================================================================
-- 1. request_report_claim(): the claim a write names in a request header
-- =============================================================================
-- PostgREST hands request headers to the transaction as request.headers. The
-- app names a claim as the report id, one space, then the claim's time
-- (which may hold spaces): lib/salary/report-claim.ts. Both outputs are null
-- when the request names no claim in that header. Most writes carry none:
-- those never parse the headers, so no header of theirs can fail them (as
-- service_request_actor, 20261031202000). A claim that is named but does not
-- parse fails the write.
CREATE FUNCTION public.request_report_claim(p_header text, OUT report_id uuid, OUT claimed_at timestamptz)
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_headers text := current_setting('request.headers', true);
  v_claim   text;
BEGIN
  IF strpos(coalesce(v_headers, ''), p_header) = 0 THEN
    RETURN;
  END IF;
  v_claim := v_headers::json ->> p_header;
  IF v_claim IS NULL THEN
    RETURN;
  END IF;
  report_id := split_part(v_claim, ' ', 1)::uuid;
  claimed_at := substring(v_claim FROM position(' ' IN v_claim) + 1)::timestamptz;
END;
$$;

COMMENT ON FUNCTION public.request_report_claim(text) IS
  'The approval claim a write names in the given request header: the report id and the claim''s time, both null when the header names none. Read by the claim triggers on salary_worked_days and salary_absence_days.';

-- Called by the two claim triggers only, which run as their owner.
REVOKE ALL ON FUNCTION public.request_report_claim(text) FROM PUBLIC, anon, authenticated, service_role;

-- =============================================================================
-- 2. salary_worked_days_report_claim_held(): its header read by the helper
-- =============================================================================
-- As in 20261209233617, with the header read by request_report_claim.
CREATE OR REPLACE FUNCTION public.salary_worked_days_report_claim_held()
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
    FROM public.request_report_claim('x-accounted-worked-hours-claim') c;
  IF v_report_id IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM 1
    FROM public.employee_worked_hours_reports r
   WHERE r.id = v_report_id
     AND r.company_id = NEW.company_id
     AND r.employee_id = NEW.employee_id
     AND r.work_date = NEW.work_date
     AND r.status = 'approving'
     AND r.decided_at = v_claimed_at
     -- Not lapsed either: past the two minutes, decide_employee_worked_hours_report
     -- lets a colleague take the claim over, and this write may be the stalled one.
     AND r.decided_at >= clock_timestamp() - interval '2 minutes'
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST: the approval''s claim on the report is no longer held'
      USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.salary_worked_days_report_claim_held() FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 3. An approved absence day is written only while the approval's claim holds
-- =============================================================================
-- An approval writes the days on the member's own session, between 'claim'
-- and 'approve' (lib/salary/absence-requests.ts). That upsert names its
-- claim in the header x-accounted-absence-claim. Under a share lock on the
-- request, each day goes through only while that claim is the request's and
-- has not lapsed (approving, claimed at that time and less than two minutes
-- ago, for that employee, the request's type and a date in its range): a
-- write that arrives after the claim lapsed, or after a colleague took it
-- over or rejected the request, is refused in its own transaction, however
-- long the request stalled on the way. decide_employee_absence_request locks
-- the request FOR UPDATE, so it waits for a write holding the share lock,
-- and a reject then sees its days. A write without the header is not
-- touched; the header only ever narrows its own request's write, so it is
-- trusted for nothing else.
CREATE FUNCTION public.salary_absence_days_request_claim_held()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_request_id uuid;
  v_claimed_at timestamptz;
BEGIN
  SELECT c.report_id, c.claimed_at INTO v_request_id, v_claimed_at
    FROM public.request_report_claim('x-accounted-absence-claim') c;
  IF v_request_id IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM 1
    FROM public.employee_absence_requests r
   WHERE r.id = v_request_id
     AND r.company_id = NEW.company_id
     AND r.employee_id = NEW.employee_id
     AND r.absence_type = NEW.absence_type
     AND NEW.absence_date BETWEEN r.date_from AND r.date_to
     AND r.status = 'approving'
     AND r.decided_at = v_claimed_at
     -- Not lapsed either: past the two minutes, decide_employee_absence_request
     -- lets a colleague take the claim over, and this write may be the stalled one.
     AND r.decided_at >= clock_timestamp() - interval '2 minutes'
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_ABSENCE_REQUEST_CLAIM_LOST: the approval''s claim on the request is no longer held'
      USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN NEW;
END;
$$;

-- Postgres checks EXECUTE on a trigger function only at CREATE TRIGGER
-- (20261028041247): nothing calls it directly.
REVOKE ALL ON FUNCTION public.salary_absence_days_request_claim_held() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER salary_absence_days_request_claim_held
  BEFORE INSERT OR UPDATE ON public.salary_absence_days
  FOR EACH ROW EXECUTE FUNCTION public.salary_absence_days_request_claim_held();

-- =============================================================================
-- 4. decide_employee_absence_request(): the reporter decides none of it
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
  'Decides an employee''s absence report under a row lock, server only: claim (pending -> approving, or a lapsed claim taken over), approve (approving -> approved, once the days are registered), release (approving -> pending, never after a takeover), reject (pending -> rejected; a taken-over report whose claim lapsed and none of whose days is in the calendar too). The person who reported the absence decides none of these. A withdraw or a reject never reaches a live approval. took_over in the answer: the claim took over a lapsed one.';

REVOKE ALL ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decide_employee_absence_request(uuid, uuid, uuid, text, timestamptz, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
