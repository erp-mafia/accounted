-- commit_supplier_credit_setoff: a supplier's credit set off against its
-- invoices, posted and settled in one transaction.
--
-- bookCreditSetoff (src/lib/invoices/supplier-credit-setoff/book.ts) posted
-- the verifikat and then linked the credit and each invoice to it, one call
-- each. Stopped after the first link, the credit was used up while an invoice
-- it had paid stayed open, to be paid once more; stopped before it, the
-- verifikat stood with nothing settled and a new try posted another.
--
-- One function is one transaction: the draft gets its number, the credit and
-- every invoice are settled against it, or none of it happened. Each link is
-- link_supplier_invoice_to_voucher's, so its rules are the ones that hold. A
-- link it refuses (an invoice paid or changed meanwhile) is an answer, not an
-- error: the number and the links before it are rolled back and the answer
-- names the invoice.
--
-- SECURITY INVOKER: the functions called here check the caller themselves.
--
-- pg-test: covered-by tests/pg/commit-supplier-credit-setoff.pg.test.ts

CREATE FUNCTION public.commit_supplier_credit_setoff(
  p_company_id uuid,
  p_user_id uuid,
  p_entry_id uuid,
  -- [{ supplier_invoice_id, amount }]: the credit first, then each invoice,
  -- every amount above zero.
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
      SELECT (e.value ->> 'supplier_invoice_id')::uuid AS supplier_invoice_id, (e.value ->> 'amount')::numeric AS amount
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

REVOKE ALL ON FUNCTION public.commit_supplier_credit_setoff(uuid, uuid, uuid, jsonb, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.commit_supplier_credit_setoff(uuid, uuid, uuid, jsonb, text, text, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.commit_supplier_credit_setoff(uuid, uuid, uuid, jsonb, text, text, text) IS
  'Posts a supplier credit set-off draft (commit_journal_entry) and settles the credit and every invoice against it (link_supplier_invoice_to_voucher) in one transaction. Answers ok false with the invoice and the link''s code, writing nothing, when a link is refused. Called by commitSupplierCreditSetoff, src/lib/bookkeeping/engine.ts.';

NOTIFY pgrst, 'reload schema';
