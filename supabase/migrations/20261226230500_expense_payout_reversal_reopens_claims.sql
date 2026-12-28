SELECT set_config('lock_timeout', '5s', true);

-- A payout of utlägg that no longer stands leaves its claims unpaid.
-- pg-test: tests/pg/expense-payout-reversal.pg.test.ts
--
-- create_expense_payout_batch books the payout's verifikat and marks the
-- claims paid by the payout (expense_claims.status, payout_batch_id). Nothing
-- took that back: a storno of the verifikat, from the verifikat page or by
-- undoing the bank row's booking, put the debt to the person back in the
-- books while the claims stayed paid. They could then not be paid out again
-- (create_expense_payout_batch takes registered claims only), not be put on a
-- payslip and not be removed, and their own verifikat could be neither
-- reversed nor deleted: each of those answers that the payout is undone
-- first, which it was. Radera verifikat on the payout left them the same way.
--
-- 1. reopen_expense_payout_claims(): the claims a payout paid are registered
--    again, once none of its verifikat stands. reverseEntry calls it after the
--    storno through its reversal hook (src/lib/expenses/payout-reversal.ts),
--    since only the application tells a storno from a rättelse: a corrected
--    payout is still paid, by the corrected verifikat.
-- 2. The payout's verifikat deleted (delete_last_voucher): the same, in the
--    same transaction, and the payout itself goes, since nothing was paid. A
--    reversed payout is kept, as its verifikat is.
-- 3. The storno of a payout whose claims were reopened is not deleted: that
--    would bring the payout's verifikat back with no claim behind it, beside
--    the payout that pays them next. A storno made before this migration left
--    its claims paid, so deleting it still puts everything back.
--
-- A claim that a bank payment paid stays held by that payment while it is
-- open again (expense_claim_live_bank_payment): the bank has sent the money,
-- so it is booked against that payment's own debit or released by an owner or
-- admin, as before a payout is booked at all. Claims repaid with the salary
-- are paid by the salary run's verifikat and are not touched here.
--
-- delete_last_voucher, create_expense_payout_batch and the enforcement
-- triggers (20240101000017) are not redefined. No existing row changes.
--
-- lock_timeout: CREATE TRIGGER takes a short table lock on journal_entries. If
-- a long transaction holds it, the migration fails after 5 s and is run again,
-- instead of queueing every booking behind it.

-- Whether a payout is still booked: its verifikat, or a correction of it, is
-- posted.
--
-- SECURITY INVOKER: a session sees the verifikat of its own company only.
CREATE FUNCTION public.expense_payout_stands(p_company_id uuid, p_batch_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  WITH RECURSIVE booked AS (
    SELECT je.id, je.status
      FROM public.journal_entries je
     WHERE je.company_id = p_company_id
       AND je.source_type = 'expense_payout'
       AND je.source_id = p_batch_id
    UNION
    SELECT c.id, c.status
      FROM booked b
      JOIN public.journal_entries c
        ON c.correction_of_id = b.id
       AND c.company_id = p_company_id
  )
  SELECT EXISTS (SELECT 1 FROM booked WHERE status = 'posted')
$$;

REVOKE ALL ON FUNCTION public.expense_payout_stands(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expense_payout_stands(uuid, uuid) TO authenticated, service_role;

-- The claims of a payout that no longer stands are registered again. Answers
-- how many: none while the payout stands, none the second time, and none for
-- claims repaid with the salary, whose payout names the run's verifikat.
--
-- SECURITY INVOKER: the caller writes expense_claims under its own rights
-- (owner, admin or member of the company).
CREATE FUNCTION public.reopen_expense_payout_claims(p_company_id uuid, p_batch_id uuid)
RETURNS integer
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_reopened integer;
BEGIN
  IF public.expense_payout_stands(p_company_id, p_batch_id)
     OR EXISTS (
       SELECT 1
         FROM public.expense_payout_batches b
         JOIN public.journal_entries je ON je.id = b.journal_entry_id
        WHERE b.id = p_batch_id
          AND b.company_id = p_company_id
          AND je.source_type <> 'expense_payout'
     ) THEN
    RETURN 0;
  END IF;

  UPDATE public.expense_claims
     SET status = 'registered',
         payout_batch_id = NULL
   WHERE company_id = p_company_id
     AND payout_batch_id = p_batch_id;
  GET DIAGNOSTICS v_reopened = ROW_COUNT;
  RETURN v_reopened;
END;
$$;

REVOKE ALL ON FUNCTION public.reopen_expense_payout_claims(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reopen_expense_payout_claims(uuid, uuid) TO authenticated, service_role;

-- The payout's verifikat is deleted.
CREATE FUNCTION public.expense_payout_verifikat_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM public.reopen_expense_payout_claims(OLD.company_id, OLD.source_id);
  DELETE FROM public.expense_payout_batches b
   WHERE b.id = OLD.source_id
     AND b.company_id = OLD.company_id
     AND b.journal_entry_id IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.expense_claims ec
        WHERE ec.payout_batch_id = b.id
          AND ec.company_id = b.company_id);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_verifikat_deleted() FROM PUBLIC, anon, authenticated;

-- The storno of a payout, or of a correction of one, is deleted: the verifikat
-- it reversed goes back to posted (delete_last_voucher, the one door that
-- makes that change). The chain is walked at most 10 corrections back, as
-- delete_last_voucher walks it.
CREATE FUNCTION public.expense_payout_verifikat_restored()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_batch_id uuid;
BEGIN
  WITH RECURSIVE chain AS (
    SELECT NEW.correction_of_id AS correction_of_id, NEW.source_type AS source_type, NEW.source_id AS source_id, 0 AS hops
    UNION ALL
    SELECT p.correction_of_id, p.source_type, p.source_id, c.hops + 1
      FROM chain c
      JOIN public.journal_entries p
        ON p.id = c.correction_of_id
       AND p.company_id = NEW.company_id
     WHERE c.hops < 10
  )
  SELECT c.source_id INTO v_batch_id
    FROM chain c
   WHERE c.source_type = 'expense_payout'
   LIMIT 1;

  IF v_batch_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.expense_claims ec
        WHERE ec.payout_batch_id = v_batch_id
          AND ec.company_id = NEW.company_id
     ) THEN
    RAISE EXCEPTION 'JOURNAL_ENTRY_DELETE_EXPENSE_PAYOUT_STORNO'
      USING ERRCODE = 'PT409',
            HINT = 'The claims the reversed payout paid are unpaid again: book the payout again instead.',
            DETAIL = NEW.id::text;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_verifikat_restored() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_payout_verifikat_deleted
  AFTER DELETE ON public.journal_entries
  FOR EACH ROW
  WHEN (OLD.source_type = 'expense_payout' AND OLD.status = 'posted' AND OLD.source_id IS NOT NULL)
  EXECUTE FUNCTION public.expense_payout_verifikat_deleted();

CREATE TRIGGER expense_payout_verifikat_restored
  BEFORE UPDATE OF status ON public.journal_entries
  FOR EACH ROW
  WHEN (OLD.status = 'reversed' AND NEW.status = 'posted' AND NEW.source_type IN ('expense_payout', 'correction'))
  EXECUTE FUNCTION public.expense_payout_verifikat_restored();

NOTIFY pgrst, 'reload schema';
