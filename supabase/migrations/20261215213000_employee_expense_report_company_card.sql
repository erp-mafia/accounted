-- An employee's receipt that the company's own card paid for.
--
-- An employee reports an expense (utlägg) with its receipt, and approving it
-- books a debt to them. When the purchase was made with the company's card
-- nobody is owed anything: until now the approver could only reject the
-- report, the employee read "rejected", and the receipt was left in the
-- archive with no way to the card purchase it belongs to.
--
-- decision_reason says why a report became no expense claim. The one reason
-- is company_card; a plain rejection has none. The status stays 'rejected',
-- so every reader of the status (the receipt's hold, the open-report caps,
-- what a package switch asks) reads such a report as decided, as it is.
--
-- decide_employee_expense_report takes it as an action of its own, under the
-- same row lock, the same role check and the same refusals as 'reject'. Both
-- functions below are those of 20261214170000 with the new column and action
-- added; their signatures and grants do not change. The receipt is filed in
-- Underlag by the server afterwards (lib/operations/company-card-receipt.ts).
--
-- LOCKS: only employee_expense_reports, which is small.
-- pg-test: tests/pg/employee-expense-reports.pg.test.ts

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.employee_expense_reports
  ADD COLUMN decision_reason text
    CHECK (decision_reason IS NULL OR decision_reason IN ('company_card')),
  ADD CONSTRAINT employee_expense_reports_reason_when_rejected
    CHECK (decision_reason IS NULL OR status = 'rejected');

COMMENT ON COLUMN public.employee_expense_reports.decision_reason IS
  'Why a rejected report became no expense claim, set with the decision and never changed: company_card (the company''s own card paid, so nobody is owed and the receipt is the underlag of that purchase). Null for a plain rejection and every other status.';

CREATE OR REPLACE FUNCTION public.employee_expense_reports_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.login_id IS DISTINCT FROM OLD.login_id
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     -- The receipt is cleared when its document row goes, never swapped.
     OR (NEW.document_id IS DISTINCT FROM OLD.document_id AND NEW.document_id IS NOT NULL) THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: what the employee reported does not change'
      USING ERRCODE = 'check_violation';
  END IF;

  -- What the employee adds after the report is made: what the expense was
  -- for, and the amount when the reading got it wrong. Each is said once, by
  -- the server for the employee, while the report waits, and neither is
  -- taken back or changed after that. Nothing else changes with them.
  IF NEW.description IS DISTINCT FROM OLD.description
     OR NEW.stated_amount_sek IS DISTINCT FROM OLD.stated_amount_sek THEN
    IF (NEW.description IS DISTINCT FROM OLD.description
        AND (OLD.description IS NOT NULL OR NEW.description IS NULL))
       OR (NEW.stated_amount_sek IS DISTINCT FROM OLD.stated_amount_sek
           AND (OLD.stated_amount_sek IS NOT NULL OR NEW.stated_amount_sek IS NULL))
       OR OLD.status <> 'pending'
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.expense_date IS DISTINCT FROM OLD.expense_date
       OR NEW.amount_sek IS DISTINCT FROM OLD.amount_sek
       OR NEW.reading IS DISTINCT FROM OLD.reading
       OR NEW.read_at IS DISTINCT FROM OLD.read_at
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.decision_reason IS DISTINCT FROM OLD.decision_reason
       OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at
       OR NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id
       OR public.jwt_caller_is_end_user() THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: what the employee reported is said once, while the report waits'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- The receipt is read once, by the server, while the report waits: the
  -- date, the amount and the reading are set together with read_at, and
  -- none of them changes after that. Nothing else changes with them.
  IF NEW.expense_date IS DISTINCT FROM OLD.expense_date
     OR NEW.amount_sek IS DISTINCT FROM OLD.amount_sek
     OR NEW.reading IS DISTINCT FROM OLD.reading
     OR NEW.read_at IS DISTINCT FROM OLD.read_at THEN
    IF OLD.read_at IS NOT NULL
       OR NEW.read_at IS NULL
       OR OLD.status <> 'pending'
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.decision_reason IS DISTINCT FROM OLD.decision_reason
       OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at
       OR NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id
       OR public.jwt_caller_is_end_user() THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IMMUTABLE: the receipt of a report is read once, while the report waits'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- A reference cleared because its row is gone (the keys' ON DELETE SET
  -- NULL), with nothing else changed: the document or the claim was deleted,
  -- by whoever may delete it.
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.decision_reason IS NOT DISTINCT FROM OLD.decision_reason
     AND NEW.taken_over_at IS NOT DISTINCT FROM OLD.taken_over_at
     AND (NEW.expense_claim_id IS NOT DISTINCT FROM OLD.expense_claim_id OR NEW.expense_claim_id IS NULL)
     AND (NEW.document_id IS DISTINCT FROM OLD.document_id
          OR NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id) THEN
    RETURN NEW;
  END IF;

  -- No person's session decides a report: the server does, through
  -- decide_employee_expense_report (sessions hold no UPDATE grant either).
  IF public.jwt_caller_is_end_user() THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: a report is decided by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    -- Only an approval claim is taken again (a new approver or a new time).
    IF NEW.expense_claim_id IS DISTINCT FROM OLD.expense_claim_id
       OR NEW.decision_reason IS DISTINCT FROM OLD.decision_reason
       OR (OLD.status <> 'approving'
           AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by
                OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
                OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
                OR NEW.taken_over_at IS DISTINCT FROM OLD.taken_over_at)) THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: a decision is made once, with its status'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- pending -> approving (claimed), rejected or withdrawn;
  -- approving -> approved (a claim is registered) or pending (released);
  -- approving -> rejected only once the approval claim has lapsed
  -- (decide_employee_expense_report has found no registered claim).
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('approving', 'rejected', 'withdrawn'))
    OR (OLD.status = 'approving' AND NEW.status IN ('approved', 'pending'))
    OR (OLD.status = 'approving' AND NEW.status = 'rejected'
        AND OLD.decided_at < clock_timestamp() - interval '2 minutes')
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is already %', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  -- An approved report names the claim registered from it, and no other.
  IF NEW.status = 'approved' AND NOT EXISTS (
    SELECT 1
      FROM public.expense_claims c
     WHERE c.id = NEW.expense_claim_id
       AND c.company_id = NEW.company_id
       AND c.metadata ->> 'employee_expense_report_id' = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED: an approved report names the expense claim registered from it'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.decide_employee_expense_report(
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
  v_row    public.employee_expense_reports%ROWTYPE;
  v_now    timestamptz := clock_timestamp();
  v_claim  jsonb;
  v_state  text;
  v_lapsed boolean;
  v_approved_now boolean := false;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'FORBIDDEN: decide_employee_expense_report is called by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('claim', 'approve', 'release', 'reject', 'company_card') THEN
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
    FROM public.employee_expense_reports
   WHERE id = p_report_id
     AND company_id = p_company_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND: report % not found', p_report_id
      USING ERRCODE = 'no_data_found';
  END IF;
  -- An employee who also writes in the company does not approve or reject
  -- their own expense: someone else does. They withdraw a waiting report
  -- through their own employee door instead.
  IF v_row.requested_by = p_actor THEN
    RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_OWN: the person who reported the expense does not decide it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Read under the row lock, which waits for a registration that holds the
  -- report (expense_claims_employee_report_claim_held).
  v_claim := public.employee_expense_report_claim_state(v_row.company_id, v_row.id);
  v_state := v_claim ->> 'state';

  -- A claim row without a posted verifikat that nothing has used, left by an
  -- approval claim that has lapsed: the request that wrote it is gone (see
  -- above), so the row is removed here, by the step that needs the report
  -- free. Its verifikat, if one was started, was never posted, or was posted
  -- and reversed, and stays the entry it is. The delete asks again, of the
  -- row as it is now, that it is unpaid, on no payslip, in no bank payment
  -- and without a posted verifikat: a row that was used since the state was
  -- read stays, and the state is read again.
  IF v_state = 'incomplete'
     AND p_action IN ('claim', 'release', 'reject', 'company_card')
     AND (v_claim ->> 'claimed_at')::timestamptz < v_now - interval '2 minutes' THEN
    -- A posting of the row's verifikat that is landing right now is waited
    -- for here, so the delete below sees it: it asks again, of the row as it
    -- then is, that no posted verifikat is the row's.
    PERFORM 1
       FROM public.journal_entries je
      WHERE je.company_id = v_row.company_id
        AND je.source_type = 'expense_claim'
        AND je.source_id = (v_claim ->> 'expense_claim_id')::uuid
        FOR UPDATE;
    DELETE FROM public.expense_claims c
     WHERE c.id = (v_claim ->> 'expense_claim_id')::uuid
       AND c.company_id = v_row.company_id
       AND c.status = 'registered'
       AND c.payout_batch_id IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.salary_line_items sl
          WHERE sl.company_id = c.company_id
            AND sl.source_expense_claim_id = c.id
       )
       AND public.expense_claim_live_bank_payment(c.company_id, c.id) IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.journal_entries je
          WHERE je.company_id = c.company_id
            AND je.status = 'posted'
            AND (je.id = c.journal_entry_id
                 OR (je.source_type = 'expense_claim' AND je.source_id = c.id))
       );
    IF FOUND THEN
      v_state := 'none';
      -- A verifikat the stopped registration had drafted for the row is
      -- cancelled, as the app cancels a draft whose posting failed: a posting
      -- that arrives late finds no draft to post. A draft that cannot be
      -- cancelled stays the draft it is; the removal stands either way.
      BEGIN
        UPDATE public.journal_entries je
           SET status = 'cancelled'
         WHERE je.company_id = v_row.company_id
           AND je.source_type = 'expense_claim'
           AND je.source_id = (v_claim ->> 'expense_claim_id')::uuid
           AND je.status = 'draft';
      EXCEPTION WHEN OTHERS THEN
        RAISE LOG 'decide_employee_expense_report: the draft verifikat of removed claim % was not cancelled: %',
          v_claim ->> 'expense_claim_id', SQLERRM;
      END;
    ELSE
      v_claim := public.employee_expense_report_claim_state(v_row.company_id, v_row.id);
      v_state := v_claim ->> 'state';
    END IF;
  END IF;

  v_lapsed := v_row.status = 'approving' AND v_row.decided_at < v_now - interval '2 minutes';

  IF p_action = 'claim' THEN
    IF v_row.status NOT IN ('pending', 'approving') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
    -- A colleague's claim that has not lapsed, or this person's own while
    -- the claim it registered is still being written.
    IF v_row.status = 'approving' AND NOT v_lapsed
       AND (v_row.decided_by IS DISTINCT FROM p_actor OR v_state = 'incomplete') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the report is being approved'
        USING ERRCODE = 'lock_not_available';
    END IF;
    -- A report whose receipt is gone is not approved: it can be rejected.
    -- Asked only while no claim that stays names the report: one that does
    -- is finished by 'approve', and nothing more is registered from it.
    IF v_state NOT IN ('registered', 'used') AND v_row.document_id IS NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING: the report has no receipt'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Nor is one whose receipt is the underlag of a posted verifikat
    -- already, other than the verifikat of the claim registered from this
    -- report: approving would book the same receipt twice. The receipt is
    -- the document itself, or another document of the company with the very
    -- same bytes (the same file sent in again after it was approved and
    -- booked, by anyone).
    IF v_state NOT IN ('registered', 'used') AND EXISTS (
      SELECT 1
        FROM public.document_attachments mine
        JOIN public.document_attachments d
          ON d.company_id = mine.company_id
         AND (d.id = mine.id OR d.sha256_hash = mine.sha256_hash)
        JOIN public.journal_entries je
          ON je.id = d.journal_entry_id
         AND je.company_id = d.company_id
       WHERE mine.id = v_row.document_id
         AND mine.company_id = v_row.company_id
         AND je.status = 'posted'
         AND NOT EXISTS (
           SELECT 1
             FROM public.expense_claims c
            WHERE c.company_id = v_row.company_id
              AND c.metadata ->> 'employee_expense_report_id' = v_row.id::text
              AND (je.id = c.journal_entry_id
                   OR (je.source_type = 'expense_claim' AND je.source_id = c.id))
         )
    ) THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_BOOKED: the receipt is the underlag of a posted verifikat already'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_row.status = 'pending' THEN
      UPDATE public.employee_expense_reports
         SET status = 'approving', decided_by = p_actor, decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSIF v_lapsed THEN
      -- A lapsed claim, taken over: never released.
      UPDATE public.employee_expense_reports
         SET decided_by = p_actor,
             decided_at = v_now,
             decision_note = NULL,
             taken_over_at = COALESCE(v_row.taken_over_at, v_now)
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    ELSE
      -- The holder asks again before the claim has lapsed (a registration
      -- that was refused, corrected and sent again): a new claim, at once.
      -- Its new time is what the next registration is bound to.
      UPDATE public.employee_expense_reports
         SET decided_at = v_now, decision_note = NULL
       WHERE id = v_row.id
      RETURNING * INTO v_row;
    END IF;
  ELSIF p_action = 'approve' THEN
    IF v_row.status = 'approved' THEN
      -- Approved already, by a decision that found the same claim first (two
      -- approvals at once, or a repeat): answered as it stands, nothing changes.
      NULL;
    ELSIF v_row.status <> 'approving' THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is %, not being approved', v_row.status
        USING ERRCODE = 'check_violation';
    ELSIF v_state NOT IN ('registered', 'used') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_NOT_REGISTERED: no registered expense claim names the report'
        USING ERRCODE = 'check_violation';
    ELSE
      -- Approved by the person whose registration stands: the one who
      -- registered the claim, also when someone else's request finishes an
      -- approval whose answer was lost.
      UPDATE public.employee_expense_reports
         SET status = 'approved',
             decided_by = COALESCE(
               (SELECT c.user_id
                  FROM public.expense_claims c
                 WHERE c.id = (v_claim ->> 'expense_claim_id')::uuid
                   AND c.company_id = v_row.company_id),
               p_actor),
             decided_at = v_now,
             decision_note = NULLIF(btrim(p_note), ''),
             expense_claim_id = (v_claim ->> 'expense_claim_id')::uuid
       WHERE id = v_row.id
      RETURNING * INTO v_row;
      v_approved_now := true;
    END IF;
  ELSIF p_action = 'release' THEN
    IF v_row.status <> 'approving'
       OR v_row.decided_by IS DISTINCT FROM p_actor
       OR p_claimed_at IS NULL
       OR v_row.decided_at IS DISTINCT FROM p_claimed_at THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the claim is no longer this one'
        USING ERRCODE = 'lock_not_available';
    END IF;
    IF v_row.taken_over_at IS NOT NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: a claim that took over a lapsed one is not released'
        USING ERRCODE = 'lock_not_available';
    END IF;
    -- A report an expense claim names never goes back to wait, where it
    -- could be rejected: with its posted verifikat, or used, it is approved,
    -- and while its registration may still be under way it stays as it is.
    IF v_state IN ('registered', 'used') THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED: an expense claim is registered from the report; approve the report'
        USING ERRCODE = 'check_violation';
    ELSIF v_state = 'incomplete' THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the expense claim of the report is being registered'
        USING ERRCODE = 'lock_not_available';
    END IF;
    UPDATE public.employee_expense_reports
       SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL
     WHERE id = v_row.id
    RETURNING * INTO v_row;
  ELSE
    -- reject and company_card: no expense claim comes of the report. The
    -- second says why: the company's own card paid, so nobody is owed, and
    -- the receipt is the underlag of the card purchase instead.
    IF v_row.status = 'approving' THEN
      -- A live claim may be registering the expense claim right now.
      IF NOT v_lapsed THEN
        RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_BEING_APPROVED: the report is being approved and cannot be rejected yet'
          USING ERRCODE = 'lock_not_available';
      END IF;
      -- A rejected report never keeps a claim.
      IF v_state IN ('registered', 'used') THEN
        RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_CLAIM_REGISTERED: an expense claim is registered from the report; approve the report'
          USING ERRCODE = 'check_violation';
      ELSIF v_state = 'incomplete' THEN
        -- Not reached: a claim row is never newer than the report's claim,
        -- and a lapsed one's was removed above.
        RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS: the expense claim of the report is being registered'
          USING ERRCODE = 'lock_not_available';
      END IF;
    ELSIF v_row.status <> 'pending' THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_DECIDED: the report is already %', v_row.status
        USING ERRCODE = 'check_violation';
    END IF;
    -- Without its receipt there is no underlag for the purchase to have.
    IF p_action = 'company_card' AND v_row.document_id IS NULL THEN
      RAISE EXCEPTION 'EMPLOYEE_EXPENSE_REPORT_RECEIPT_MISSING: the report has no receipt'
        USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.employee_expense_reports
       SET status = 'rejected',
           decided_by = p_actor,
           decided_at = v_now,
           decision_note = NULLIF(btrim(p_note), ''),
           decision_reason = CASE WHEN p_action = 'company_card' THEN 'company_card' END
     WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'employee_id', v_row.employee_id,
    'document_id', v_row.document_id,
    'expense_date', v_row.expense_date,
    'amount_sek', v_row.amount_sek,
    'description', v_row.description,
    'status', v_row.status,
    'decision_reason', v_row.decision_reason,
    'decided_at', v_row.decided_at,
    'decided_by', v_row.decided_by,
    'approved_now', v_approved_now,
    'took_over', v_row.taken_over_at IS NOT NULL,
    'expense_claim_id', v_row.expense_claim_id,
    'claim_state', v_state
  );
END;
$function$;

COMMENT ON FUNCTION public.decide_employee_expense_report(uuid, uuid, uuid, text, timestamptz, text) IS
  'Decides an employee''s expense report under a row lock, server only: claim (pending -> approving, a lapsed claim taken over, or the holder''s own claim taken again; refused while the receipt is the underlag of another posted verifikat), approve (approving -> approved, once a registered expense claim names the report; an approved report is answered as it stands), release (approving -> pending, never after a takeover nor while a claim names the report), reject (pending -> rejected; a report whose approval claim has lapsed and that no registered claim names too), company_card (as reject, with decision_reason company_card: the company''s own card paid, so nobody is owed; refused without a receipt). A claim row left without a posted verifikat by a lapsed approval claim is removed by claim, release, reject and company_card, unless it has been paid out, put on a payslip or taken into a bank payment: such a row stays and approves the report. The person who reported the expense decides none of these. claim_state in the answer: none, incomplete, used or registered (employee_expense_report_claim_state); approved_now: this call made the approval, whoever is named as its approver (the person whose registration stands).';

NOTIFY pgrst, 'reload schema';
