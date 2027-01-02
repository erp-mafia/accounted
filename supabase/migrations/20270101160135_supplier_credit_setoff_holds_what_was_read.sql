-- commit_supplier_credit_setoff refuses a set-off when what is left of the
-- credit or of an invoice is not what the caller read.
--
-- The caller reads what is left, checks the set-off against it and then
-- posts. Each link asks only that the amount still fits, so two bookings of
-- the same set-off at the same moment (two approvals of one agent's twin
-- proposals, the button in two tabs) both went through while the credit had
-- room for both. The function holds the company's lock from its first line, so
-- the second one sees what the first left: each link may now say what it
-- leaves (remaining_after), and anything else is answered as a refused link,
-- with everything rolled back.
--
-- Additive: a caller that sends no remaining_after is answered as before. The
-- body is 20261228112000's with that check added; signature, grants and
-- SECURITY INVOKER are unchanged.
--
-- pg-test: covered-by tests/pg/commit-supplier-credit-setoff.pg.test.ts

CREATE OR REPLACE FUNCTION public.commit_supplier_credit_setoff(
  p_company_id uuid,
  p_user_id uuid,
  p_entry_id uuid,
  -- [{ supplier_invoice_id, amount, remaining_after }]: the credit first, then
  -- each invoice, every amount above zero. remaining_after (optional) is what
  -- the caller read that the link leaves, to the öre, below zero on the credit.
  p_links jsonb,
  p_commit_method text DEFAULT NULL,
  p_actor_type text DEFAULT NULL,
  p_actor_label text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_voucher_number integer;
  v_link record;
  v_linked jsonb;
  v_refusal jsonb;
  v_debit numeric;
  v_credit numeric;
  v_settled_debit numeric;
  v_settled_credit numeric;
BEGIN
  IF COALESCE(jsonb_array_length(p_links), 0) < 2 THEN
    RAISE EXCEPTION 'commit_supplier_credit_setoff: a set-off settles a credit and at least one invoice'
      USING ERRCODE = '22023';
  END IF;

  -- commit_journal_entry's first lock, before the draft and any invoice.
  PERFORM public.lock_cash_account_company(p_company_id);

  -- Pin what this function can post: a payment draft of this company that
  -- names no invoice, as a verifikat for several does.
  PERFORM 1
    FROM public.journal_entries je
   WHERE je.id = p_entry_id
     AND je.company_id = p_company_id
     AND je.status = 'draft'
     AND je.source_type = 'supplier_invoice_paid'
     AND je.source_id IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Valid supplier set-off draft not found: %', p_entry_id USING ERRCODE = '22023';
  END IF;

  -- The inner block is what a refused link rolls back.
  BEGIN
    SELECT c.voucher_number INTO v_voucher_number
      FROM public.commit_journal_entry(p_company_id, p_entry_id, p_commit_method, NULL, p_actor_type, p_actor_label) AS c;

    FOR v_link IN
      SELECT (e.value ->> 'supplier_invoice_id')::uuid AS supplier_invoice_id, (e.value ->> 'amount')::numeric AS amount,
             (e.value ->> 'remaining_after')::numeric AS remaining_after
        FROM jsonb_array_elements(p_links) WITH ORDINALITY AS e(value, position)
       ORDER BY e.position
    LOOP
      v_linked := public.link_supplier_invoice_to_voucher(
        p_supplier_invoice_id => v_link.supplier_invoice_id,
        p_journal_entry_id => p_entry_id,
        p_user_id => p_user_id,
        p_company_id => p_company_id,
        p_amount => v_link.amount,
        p_actor_type => p_actor_type,
        p_actor_label => p_actor_label
      );
      -- It fitted, but beside something that landed after the caller read what
      -- was left: the same set-off approved twice at once, most likely. Both
      -- sides are whole öre, rounded by the same rule, so one öre is a change.
      IF (v_linked ->> 'ok')::boolean AND abs((v_linked ->> 'remaining_amount')::numeric - v_link.remaining_after) > 0.005 THEN
        v_linked := jsonb_build_object(
          'ok', false,
          'code', 'SETOFF_REMAINING_CHANGED',
          'details', jsonb_build_object('remaining_after', v_linked -> 'remaining_amount', 'expected', v_link.remaining_after)
        );
      END IF;
      IF NOT COALESCE((v_linked ->> 'ok')::boolean, false) THEN
        v_refusal := jsonb_build_object(
          'ok', false,
          'code', v_linked ->> 'code',
          'supplier_invoice_id', v_link.supplier_invoice_id,
          'details', v_linked -> 'details'
        );
        RAISE EXCEPTION 'SETOFF_LINK_REFUSED' USING ERRCODE = 'SL001';
      END IF;
    END LOOP;
  EXCEPTION WHEN SQLSTATE 'SL001' THEN
    RETURN v_refusal;
  END;

  -- A set-off uses a credit up, and nothing of the verifikat may be left over:
  -- every krona it moves on 244x is settled on the credit or on an invoice.
  SELECT COALESCE(sum(l.debit_amount), 0), COALESCE(sum(l.credit_amount), 0)
    INTO v_debit, v_credit
    FROM public.journal_entry_lines l
   WHERE l.journal_entry_id = p_entry_id AND l.account_number LIKE '244%';
  SELECT COALESCE(sum(p.amount) FILTER (WHERE p.amount > 0), 0), COALESCE(-sum(p.amount) FILTER (WHERE p.amount < 0), 0)
    INTO v_settled_debit, v_settled_credit
    FROM public.supplier_invoice_payments p
   WHERE p.company_id = p_company_id AND p.journal_entry_id = p_entry_id;
  IF v_credit = 0 OR abs(v_debit - v_settled_debit) > 0.005 OR abs(v_credit - v_settled_credit) > 0.005 THEN
    RAISE EXCEPTION 'The set-off voucher moves % / % on supplier debts, its invoices settle % / %',
      v_debit, v_credit, v_settled_debit, v_settled_credit
      USING ERRCODE = '23514';
  END IF;

  RETURN jsonb_build_object('ok', true, 'voucher_number', v_voucher_number);
END;
$function$;

COMMENT ON FUNCTION public.commit_supplier_credit_setoff(uuid, uuid, uuid, jsonb, text, text, text) IS
  'Posts a supplier credit set-off draft (commit_journal_entry) and settles the credit and every invoice against it (link_supplier_invoice_to_voucher) in one transaction. Answers ok false with the invoice and the link''s code, writing nothing, when a link is refused, or leaves something else than the remaining_after its link names (SETOFF_REMAINING_CHANGED). Called by commitSupplierCreditSetoff, src/lib/bookkeeping/engine.ts.';

NOTIFY pgrst, 'reload schema';
