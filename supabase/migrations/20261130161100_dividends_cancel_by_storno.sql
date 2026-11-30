-- =============================================================================
-- dividends: a booked or paid dividend is cancelled by storno
--
--   1. dividends.decision_reversal_entry_id, payout_reversal_entry_id: the
--      storno verifikat that reversed the dividend's decision and payout when
--      it was cancelled (lib/bolaget/capital/dividends.ts cancelDividend,
--      through the bookkeeping engine's storno). Written once.
--   2. dividends_guard: a booked or paid dividend moves to cancelled exactly
--      when the stornos of the verifikat it posted are recorded in the same
--      write (its decision, and its payout once paid). A dividend recorded
--      from the ledger (origin 'ledger', the "who received" step) posted
--      nothing of its own: its record is cancelled without a storno, and the
--      verifikat it named can be named again (the unique indexes of
--      20261130161000 leave cancelled dividends out). Every other rule of
--      20261030020000 stays as it was.
--   3. pending_operations.operation_type: cancel_dividend, staged by
--      gnubok_cancel_dividend (operation dividends.cancel).
--
-- A cancelled dividend leaves KU31 and the K10 underlag, which read booked
-- and paid dividends only, and the fritt eget kapital check, which skips
-- cancelled ones.
--
-- pg-test: tests/pg/capital-events.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.dividends
  ADD COLUMN IF NOT EXISTS decision_reversal_entry_id uuid REFERENCES public.journal_entries(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payout_reversal_entry_id uuid REFERENCES public.journal_entries(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.dividends.decision_reversal_entry_id IS
  'The storno of decision_entry_id posted when the dividend was cancelled.';
COMMENT ON COLUMN public.dividends.payout_reversal_entry_id IS
  'The storno of payout_entry_id posted when the paid dividend was cancelled.';

CREATE OR REPLACE FUNCTION public.dividends_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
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
    -- writes the verifikat id after the engine posted it, so two approvals
    -- racing each other cannot both post. A claim whose posting failed (no
    -- verifikat id yet) is released back one step; nothing else goes back.
    IF OLD.status = 'paid' AND NEW.status IS DISTINCT FROM OLD.status
       AND NOT (NEW.status = 'booked' AND OLD.payout_entry_id IS NULL AND OLD.origin = 'register') THEN
      RAISE EXCEPTION 'DIVIDEND_STATUS_INVALID: a paid dividend does not change status'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'cancelled' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'DIVIDEND_STATUS_INVALID: a cancelled dividend does not change status'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'booked' AND NEW.status NOT IN ('booked', 'paid')
       AND NOT (NEW.status = 'decided' AND OLD.decision_entry_id IS NULL AND OLD.origin = 'register') THEN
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
       OR (OLD.payout_entry_id IS NOT NULL AND NEW.payout_entry_id IS DISTINCT FROM OLD.payout_entry_id)
       OR (OLD.payout_entry_id IS NOT NULL AND NEW.paid_on IS DISTINCT FROM OLD.paid_on) THEN
      RAISE EXCEPTION 'DIVIDEND_FROZEN: a booked dividend keeps its decision; correct the verifikat by storno'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.dividends_guard() FROM PUBLIC, anon, authenticated;

-- pending_operations.operation_type: cancel_dividend. Same expand pattern as
-- 20261125150000, the list read from the constraint's current definition.
DO $$
DECLARE
  v_types text[];
  v_new text;
BEGIN
  SELECT array_agg(DISTINCT m[1] ORDER BY m[1])
    INTO v_types
    FROM pg_constraint c,
         LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([a-z0-9_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.pending_operations'::regclass
     AND c.conname = 'pending_operations_operation_type_check';
  IF v_types IS NULL OR cardinality(v_types) < 150 THEN
    RAISE EXCEPTION 'pending_operations_operation_type_check: expected the full list, read % values', coalesce(cardinality(v_types), 0);
  END IF;
  FOREACH v_new IN ARRAY ARRAY['cancel_dividend'] LOOP
    IF NOT (v_new = ANY (v_types)) THEN
      v_types := v_types || v_new;
    END IF;
  END LOOP;
  ALTER TABLE public.pending_operations DROP CONSTRAINT pending_operations_operation_type_check;
  EXECUTE format(
    'ALTER TABLE public.pending_operations ADD CONSTRAINT pending_operations_operation_type_check CHECK (operation_type IN (%s)) NOT VALID',
    (SELECT string_agg(quote_literal(t), ', ') FROM unnest(v_types) AS t)
  );
END;
$$;

ALTER TABLE public.pending_operations
  VALIDATE CONSTRAINT pending_operations_operation_type_check;

NOTIFY pgrst, 'reload schema';
