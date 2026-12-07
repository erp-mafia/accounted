-- release_rot_rut_settlement_on_reversal: a corrected payout verifikat keeps
-- its begäran.
--
-- A begäran is settled while a live verifikat books Skatteverket's payout of
-- it (rot_rut_payout_requests.settlement_journal_entry_id): the payout
-- match's own verifikat, a linked one, or since 20261201233000 the
-- samlingsverifikat of a batch match that carried the payout beside the
-- customers' payments. A storno of that verifikat releases the begäran, so
-- the payout can be booked again (20260923100000).
--
-- The gap. A rättelse (correctEntry, lib/core/bookkeeping/storno-service.ts)
-- is a storno too: it posts the storno, posts the corrected verifikat with
-- correction_of_id naming the original, and only then marks the original
-- reversed. The trigger fired on that last step and released the begäran,
-- while the corrected verifikat still booked its payout. The begäran then
-- read as open, so another bank row could settle it again and credit 1513 a
-- second time for one payout (the batch match, the payout match and the
-- link all take an open begäran). The payment rows of the same verifikat
-- follow the correction (relinkPaymentRowsToEntry, PH 227: a correction
-- rebooks the same affärshändelse), and so do the records it books; the
-- begäran was the one record left behind, released by this trigger before
-- any relink could move it.
--
-- The fix: when the reversed verifikat has a posted correction
-- (correction_of_id = NEW.id), each begäran that pointed at it now points at
-- the correction; else it is released as before. correctEntry posts
-- the correction before it marks the original reversed, so the correction
-- is there when the trigger fires; a plain storno (reverseEntry) has none.
-- A storno of the correction itself releases the begäran, and a correction
-- of a correction moves them on. Company-scoped as before; the lookup reads
-- idx_journal_entries_correction_of_id.
--
-- Unchanged: the trigger (AFTER UPDATE OF status, NEW.status = 'reversed'),
-- SECURITY DEFINER, search_path and the grants (CREATE OR REPLACE with the
-- same signature). The body is copied from 20260923100000, the only
-- definition.
--
-- pg-test: tests/pg/rot-rut-settlement-follows-correction.pg.test.ts

CREATE OR REPLACE FUNCTION public.release_rot_rut_settlement_on_reversal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_correction_id uuid;
BEGIN
  -- correctEntry's corrected verifikat: it books the payout now.
  SELECT je.id INTO v_correction_id
  FROM public.journal_entries je
  WHERE je.correction_of_id = NEW.id
    AND je.company_id = NEW.company_id
    AND je.status = 'posted'
  ORDER BY je.created_at DESC, je.id DESC
  LIMIT 1;

  UPDATE public.rot_rut_payout_requests
  SET settlement_journal_entry_id = v_correction_id
  WHERE company_id = NEW.company_id
    AND settlement_journal_entry_id = NEW.id;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.release_rot_rut_settlement_on_reversal() FROM PUBLIC, anon, authenticated;
