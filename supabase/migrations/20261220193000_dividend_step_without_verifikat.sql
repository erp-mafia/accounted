-- A step of a dividend whose verifikat was never posted can be taken back.
-- pg-test: tests/pg/capital-events.pg.test.ts
--
-- Booking a dividend, or its payout, claims the step on the row and then posts
-- the verifikat. The id of the verifikat used to be written last. When an
-- answer was lost on the way back (a timeout after the database had
-- committed), the dividend either stood booked with no verifikat and could not
-- be booked again, or went back to decided beside a posted verifikat nothing
-- named, and could be booked a second time.
--
-- lib/bolaget/capital/dividends.ts now names the verifikat on the row while it
-- is a draft, before it is posted. The one change here lets such a claim be
-- released when the draft it names is cancelled, which is final: a cancelled
-- verifikat is never posted. A step whose verifikat is a draft, posted,
-- reversed or cannot be read still never goes back, and the release must clear
-- the name in the same write.
--
-- Every other rule is as in 20261130161100, and the writes of the code served
-- before this pass as they did.
CREATE OR REPLACE FUNCTION public.dividends_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_decision_undone boolean := false;
  v_payout_undone boolean := false;
BEGIN
  IF pg_trigger_depth() > 1 OR current_setting('gnubok.allow_delete', true) = 'true' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DIVIDEND_APPEND_ONLY: a dividend is cancelled, never deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'DIVIDEND_APPEND_ONLY: who and where a dividend came from never change'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A storno once recorded stays, and only the cancellation records one.
  IF (OLD.decision_reversal_entry_id IS NOT NULL AND NEW.decision_reversal_entry_id IS DISTINCT FROM OLD.decision_reversal_entry_id)
     OR (OLD.payout_reversal_entry_id IS NOT NULL AND NEW.payout_reversal_entry_id IS DISTINCT FROM OLD.payout_reversal_entry_id) THEN
    RAISE EXCEPTION 'DIVIDEND_FROZEN: the storno of a cancelled dividend never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.decision_reversal_entry_id IS DISTINCT FROM OLD.decision_reversal_entry_id
      OR NEW.payout_reversal_entry_id IS DISTINCT FROM OLD.payout_reversal_entry_id)
     AND NOT (OLD.status IN ('booked', 'paid') AND NEW.status = 'cancelled') THEN
    RAISE EXCEPTION 'DIVIDEND_STATUS_INVALID: a storno is recorded only when a booked dividend is cancelled'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Cancelling a booked or paid dividend: the stornos of what it posted are
  -- recorded in the same write. A ledger record posted nothing of its own.
  IF OLD.status IN ('booked', 'paid') AND NEW.status = 'cancelled' THEN
    IF OLD.origin = 'register' AND NOT (
         OLD.decision_entry_id IS NOT NULL
         AND NEW.decision_reversal_entry_id IS NOT NULL
         AND (OLD.status = 'booked' OR (OLD.payout_entry_id IS NOT NULL AND NEW.payout_reversal_entry_id IS NOT NULL))
       ) THEN
      RAISE EXCEPTION 'DIVIDEND_STATUS_INVALID: a booked dividend is cancelled only with the stornos of its verifikat'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    -- A booking claims its step first (decided -> booked, booked -> paid) and
    -- names its verifikat while that is a draft, so two approvals racing each
    -- other cannot both post and a step never hides a posted verifikat. A claim
    -- with no verifikat, or with one that is cancelled for good, is released
    -- back one step; nothing else goes back.
    IF OLD.status = 'booked' AND NEW.status = 'decided' AND OLD.decision_entry_id IS NOT NULL AND NEW.decision_entry_id IS NULL THEN
      v_decision_undone := EXISTS (
        SELECT 1 FROM public.journal_entries e
         WHERE e.id = OLD.decision_entry_id AND e.company_id = OLD.company_id AND e.status = 'cancelled');
    ELSIF OLD.status = 'paid' AND NEW.status = 'booked' AND OLD.payout_entry_id IS NOT NULL AND NEW.payout_entry_id IS NULL THEN
      v_payout_undone := OLD.origin = 'register' AND EXISTS (
        SELECT 1 FROM public.journal_entries e
         WHERE e.id = OLD.payout_entry_id AND e.company_id = OLD.company_id AND e.status = 'cancelled');
    END IF;
    IF OLD.status = 'paid' AND NEW.status IS DISTINCT FROM OLD.status
       AND NOT (NEW.status = 'booked' AND (OLD.payout_entry_id IS NULL OR v_payout_undone) AND OLD.origin = 'register') THEN
      RAISE EXCEPTION 'DIVIDEND_STATUS_INVALID: a paid dividend does not change status'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'cancelled' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'DIVIDEND_STATUS_INVALID: a cancelled dividend does not change status'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'booked' AND NEW.status NOT IN ('booked', 'paid')
       AND NOT (NEW.status = 'decided' AND (OLD.decision_entry_id IS NULL OR v_decision_undone) AND OLD.origin = 'register') THEN
      RAISE EXCEPTION 'DIVIDEND_STATUS_INVALID: a booked dividend can only be paid'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD.status <> 'decided' AND NEW.status <> 'decided' THEN
    IF NEW.decided_on IS DISTINCT FROM OLD.decided_on
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.share_class_ids IS DISTINCT FROM OLD.share_class_ids
       OR NEW.amount_per_share IS DISTINCT FROM OLD.amount_per_share
       OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
       OR NEW.record_date IS DISTINCT FROM OLD.record_date
       OR NEW.record_date_basis IS DISTINCT FROM OLD.record_date_basis
       OR NEW.payment_date IS DISTINCT FROM OLD.payment_date
       OR NEW.source_account IS DISTINCT FROM OLD.source_account
       OR NEW.prudence_confirmed IS DISTINCT FROM OLD.prudence_confirmed
       OR NEW.equity_check IS DISTINCT FROM OLD.equity_check
       OR (OLD.decision_entry_id IS NOT NULL AND NEW.decision_entry_id IS DISTINCT FROM OLD.decision_entry_id)
       OR (OLD.decision_id IS NOT NULL AND NEW.decision_id IS DISTINCT FROM OLD.decision_id)
       OR (OLD.payout_entry_id IS NOT NULL AND NOT v_payout_undone AND NEW.payout_entry_id IS DISTINCT FROM OLD.payout_entry_id)
       OR (OLD.payout_entry_id IS NOT NULL AND NOT v_payout_undone AND NEW.paid_on IS DISTINCT FROM OLD.paid_on) THEN
      RAISE EXCEPTION 'DIVIDEND_FROZEN: a booked dividend keeps its decision; correct the verifikat by storno'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.dividends_guard() FROM PUBLIC, anon, authenticated;
