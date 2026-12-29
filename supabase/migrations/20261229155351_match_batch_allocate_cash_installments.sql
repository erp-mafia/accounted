-- match_batch_allocate books one installment of an unbooked kontantmetoden
-- invoice in a samlingsverifikat.
--
-- Under kontantmetoden an invoice has no verifikat until it is paid, and its
-- moms belongs to the period the payment is received (ML 7 kap. 16 §). The
-- batch match took such an invoice only when the bank row paid all of it
-- (20261031100700), so one invoice paid in part refused the whole deposit.
--
-- 1. An allocation may carry cash_paid_before: what was paid on the invoice
--    before this row. Its p_cash_lines are then its share of the sale
--    (buildInvoiceCashPartialLines, lib/bookkeeping/invoice-lines.ts, planned
--    by lib/invoices/batch-cash-method-guard.ts), worked out from that amount,
--    so they book only while the invoice, locked here, still has it as its
--    paid_amount: BATCH_CASH_INSTALLMENT_CHANGED otherwise, nothing written.
--    Refused for an invoice with a ROT/RUT or grön teknik deduction. Every
--    other check on the lines stays: SEK, no verifikat, kontantmetoden, one
--    side each, whole öre, active accounts, crediting net the allocation.
--    An allocation without the key is judged as before, so nothing changes
--    for a caller that does not send it. The application sends it only while
--    CASH_PARTIAL_PAYMENTS_ENABLED is set (off by default).
--
-- 2. invoice_payments.cash_installment, on the payment row of such an
--    installment: the net credit per account of the invoice's own rows, and
--    the verifikat they are in. The verifikat holds other invoices' sales on
--    the same accounts, so its lines do not say what this invoice has had
--    booked, and the next installment is checked against that
--    (checkPriorCashRecognition, lib/bookkeeping/invoice-entries.ts). A
--    nullable jsonb without a default: catalogue only, no row is rewritten.
--    The storno of the verifikat deletes the payment row and the record with
--    it (payment-sync.ts).
--
-- 3. The rows of a self-billed invoice name it by the customer's number: it
--    has no invoice_number of its own, so its 1510 row read "Faktura " with no
--    number. The header already read both (20260929015251).
--
-- The rest of the body is copied from
-- 20261201233000_match_batch_allocate_rot_rut_payouts, the newest definition.
-- The signature is the same, so CREATE OR REPLACE keeps owner and grants.
--
-- pg-test: tests/pg/match-batch-allocate-cash-installments.pg.test.ts

SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.invoice_payments
  ADD COLUMN IF NOT EXISTS cash_installment jsonb;

COMMENT ON COLUMN public.invoice_payments.cash_installment IS
  'On the payment of one installment of an unbooked kontantmetoden invoice booked by match_batch_allocate: {"journal_entry_id": the samlingsverifikat, "net_credit": {account: credit less debit of this invoice''s own rows in it}}. NULL on every other payment.';

CREATE OR REPLACE FUNCTION public.match_batch_allocate(p_tx_id uuid, p_allocations jsonb, p_company_id uuid, p_user_id uuid DEFAULT NULL::uuid, p_actor_type text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text, p_fee_lines jsonb DEFAULT NULL::jsonb, p_cash_lines jsonb DEFAULT NULL::jsonb, p_debt_lines jsonb DEFAULT NULL::jsonb, p_payout_lines jsonb DEFAULT NULL::jsonb, p_event_ids uuid[] DEFAULT NULL::uuid[], p_event_mode text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tx RECORD;
  v_booked_by uuid;           -- the posted verifikat that already books the row
  v_bank_context jsonb;
  v_bank_account text;
  v_tx_abs numeric;
  v_tx_date_short text;
  v_allocation jsonb;
  v_alloc_index int := 0;
  v_kind text;
  v_invoice_id uuid;
  v_supplier_invoice_id uuid;
  v_alloc_amount numeric;
  v_total_allocated numeric := 0;
  v_has_customer boolean := false;
  v_has_supplier boolean := false;
  v_seen_ids text[] := ARRAY[]::text[];
  v_target_id text;
  v_invoice RECORD;
  v_si_invoice RECORD;
  v_supplier_name text;
  v_supplier_invoice_number text;
  v_invoice_number text;
  v_fiscal_period_id uuid;
  v_period_is_closed boolean;
  v_period_locked_at timestamptz;
  v_journal_entry_id uuid := gen_random_uuid();
  v_voucher_series text := 'A';
  v_voucher_number int;
  v_entry_description text;
  v_source_type text;
  v_line_sort_order int := 0;
  v_new_paid numeric;
  v_new_remaining numeric;
  v_new_status text;
  v_now timestamptz := now();
  v_payment_id uuid;
  v_results jsonb := '[]'::jsonb;
  v_inv_remaining numeric;
  v_inv_currency text;
  v_inv_fx_rate numeric;
  v_inv_total numeric;
  v_booked_sek numeric;
  v_fx_diff numeric;
  v_paid_in_inv_currency numeric;
  v_payment_rate numeric;     -- round-3 (swedish-compliance traceability)
  v_inv_number_short text;
  v_caller uuid;
  v_ore_diff numeric;         -- remaining - allocation, öre-rounded (#1717)
  v_doc_dims jsonb := '{}'::jsonb;   -- the settled document's bag (coerce_dimensions_bag)
  v_bank_dims jsonb := '{}'::jsonb;  -- the bank leg's bag: shared by every document, else {}
  v_series_raw text;          -- the company's series for v_source_type
  v_counterparty_name text;   -- customer or supplier named in a one-invoice header
  v_fee jsonb;                -- one row of p_fee_lines
  v_fee_index int := 0;
  v_fee_account text;
  v_fee_amount numeric;
  v_total_fees numeric := 0;  -- the fee rows together
  v_net_settled numeric;      -- what the bank row must carry: invoices -/+ fees
  v_cash_given boolean := false;  -- p_cash_lines names at least one invoice
  v_accounting_method text;   -- company_settings.accounting_method
  v_cash_lines jsonb;         -- p_cash_lines for the current invoice
  v_cash_line jsonb;
  v_cash_line_index int;
  v_cash_debit numeric;
  v_cash_credit numeric;
  v_cash_account text;
  v_cash_net numeric;         -- one invoice's lines: credit - debit
  v_cash_count int := 0;      -- allocations booked from p_cash_lines
  v_installment boolean;      -- the allocation is one installment (cash_paid_before, 20261229155351)
  v_inv_journal_entry_id uuid; -- the customer invoice's issue verifikat
  v_carried jsonb;            -- document_carried_sek for that invoice
  v_booked_ore numeric;       -- öresavrundning that verifikat booked (bookedOreRounding, 20261119090000)
  v_debt jsonb;               -- one row of p_debt_lines (20261120150000, 20261124100000)
  v_debt_index int := 0;
  v_debt_account text;
  v_debt_code text;           -- BATCH_DEBT on a supplier batch, BATCH_RECEIVABLE on a customer batch (20261124100000)
  v_debt_pattern text;        -- the side's account group: ^244[0-9]$ supplier, ^151[0-9]$ customer (20261124100000)
  v_debt_amount numeric;
  v_total_debts numeric := 0; -- the rows from before together (supplier debt or customer receivable)
  v_payout jsonb;             -- one row of p_payout_lines: a ROT/RUT begäran Skatteverket paid with the row
  v_payout_index int := 0;
  v_payout_id_text text;
  v_payout_request RECORD;
  v_payout_amount numeric;
  v_payout_line jsonb;
  v_payout_line_index int;
  v_payout_debit numeric;
  v_payout_credit numeric;
  v_payout_account text;
  v_payout_net numeric;       -- one begäran's lines: credit - debit
  v_payout_seen text[] := ARRAY[]::text[];
  v_payout_has_1513 boolean := false;
  v_payout_status text;
  v_total_payouts numeric := 0;  -- the begäran paid with the row, together
  v_payout_results jsonb := '[]'::jsonb;
BEGIN
  -- Actor resolution. p_user_id is an assertion by the caller, so it is
  -- honored ONLY when the caller holds the service role (the cookieless
  -- server client used by the pending-operations commit path, where
  -- auth.uid() is NULL). Any other caller is pinned to its own auth.uid():
  -- otherwise an authenticated PostgREST caller could pass another user's
  -- UUID and walk through the membership gate below. Same shape as
  -- undo_sie_import (20260727121000).
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_UNAUTHORIZED');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = v_caller AND company_id = p_company_id
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_UNAUTHORIZED');
  END IF;

  PERFORM public.lock_cash_account_booking_state(p_company_id);

  SELECT * INTO v_tx FROM public.transactions
  WHERE id = p_tx_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'BATCH_TX_NOT_FOUND'); END IF;
  -- The row as decideBankRowRebooking reads it (lib/transactions/is-booked.ts,
  -- 20261101023500): the pointer and the bank_line links to a posted verifikat
  -- book it, a pointer at a verifikat no longer posted does not, and an
  -- ignored row can carry no verifikat.
  IF v_tx.is_ignored THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BANK_ROW_IGNORED');
  END IF;
  v_booked_by := public.bank_row_posted_anchor(p_company_id, v_tx.id, v_tx.journal_entry_id);
  IF v_booked_by IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_TX_ALREADY_BOOKED',
      'details', jsonb_build_object('journal_entry_id', v_booked_by));
  END IF;
  -- A foreign row, as bulk_book_transactions and create_expense_payout_batch
  -- refuse one (20261101120200): the debit and credit columns are kronor, this
  -- function has no way to read a foreign row in them, and the figure it wrote
  -- balanced, so no trigger saw 1000 EUR booked as 1000 kr.
  IF upper(COALESCE(v_tx.currency, 'SEK')) <> 'SEK' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FOREIGN_CURRENCY',
      'details', jsonb_build_object('currency', v_tx.currency));
  END IF;
  IF v_tx.amount = 0 THEN RETURN jsonb_build_object('ok', false, 'code', 'BATCH_TX_ZERO_AMOUNT'); END IF;
  v_tx_abs := ABS(v_tx.amount);
  v_tx_date_short := LEFT(v_tx.date::text, 10);

  IF jsonb_typeof(p_allocations) IS DISTINCT FROM 'array' OR jsonb_array_length(p_allocations) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_NO_ALLOCATIONS');
  END IF;

  -- Kontantmetoden (20261031100700): p_cash_lines is an object keyed by
  -- customer invoice id; SQL NULL, JSON null or {} names none.
  IF p_cash_lines IS NOT NULL AND jsonb_typeof(p_cash_lines) <> 'null' THEN
    IF jsonb_typeof(p_cash_lines) <> 'object' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
        'details', jsonb_build_object('reason', 'not_an_object'));
    END IF;
    v_cash_given := EXISTS (SELECT 1 FROM jsonb_object_keys(p_cash_lines));
  END IF;
  SELECT cs.accounting_method INTO v_accounting_method
  FROM public.company_settings cs WHERE cs.company_id = p_company_id;

  FOR v_allocation IN
    SELECT value FROM jsonb_array_elements(p_allocations) AS t(value)
    ORDER BY COALESCE(value->>'invoice_id', value->>'supplier_invoice_id', '')
  LOOP
    v_kind := v_allocation->>'kind';
    v_alloc_amount := (v_allocation->>'amount')::numeric;
    v_target_id := COALESCE(v_allocation->>'invoice_id', v_allocation->>'supplier_invoice_id');

    IF v_alloc_amount IS NULL OR v_alloc_amount <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_INVALID_AMOUNT',
        'details', jsonb_build_object('index', v_alloc_index, 'amount', v_alloc_amount));
    END IF;
    IF v_target_id IS NOT NULL AND v_target_id = ANY(v_seen_ids) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_DUPLICATE_ALLOCATION',
        'details', jsonb_build_object('id', v_target_id, 'index', v_alloc_index));
    END IF;
    IF v_target_id IS NOT NULL THEN v_seen_ids := array_append(v_seen_ids, v_target_id); END IF;
    v_total_allocated := v_total_allocated + v_alloc_amount;

    IF v_kind = 'customer_invoice' THEN
      v_has_customer := true;
      v_invoice_id := (v_allocation->>'invoice_id')::uuid;
      SELECT * INTO v_invoice FROM public.invoices
      WHERE id = v_invoice_id AND company_id = p_company_id FOR UPDATE;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_INVOICE_NOT_FOUND',
          'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id));
      END IF;
      IF v_invoice.status NOT IN ('sent', 'overdue', 'partially_paid') THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_INVOICE_NOT_OPEN',
          'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id, 'status', v_invoice.status));
      END IF;

      -- Kontantmetoden (20261031100700): an invoice with no verifikat has no
      -- 1510 to clear; its sale is booked at payment. p_cash_lines carries
      -- that part of the verifikat (buildBatchCashLines,
      -- lib/invoices/batch-cash-method-guard.ts: the single cash match's entry
      -- without its bank leg). Accepted only for an unbooked invoice of a
      -- kontantmetoden company, SEK on a SEK row, nothing paid before and
      -- settled in full (inside the öresavrundning band), each line one side
      -- in whole öre on an active account, the lines crediting net exactly
      -- the allocation. Without lines such an invoice is refused, as the
      -- application already refused it.
      -- One installment of such an invoice (20261229155351) is an allocation that
      -- says what was paid before it, cash_paid_before: its lines are a share
      -- worked out from that amount (buildInvoiceCashPartialLines), so they
      -- book only while the invoice, now locked, still has it. Never an
      -- invoice with a ROT/RUT or grön teknik deduction: no rule splits
      -- Skatteverket's share over the customer's installments.
      v_cash_lines := CASE WHEN v_cash_given THEN p_cash_lines -> v_invoice_id::text END;
      IF v_cash_lines IS NOT NULL AND jsonb_typeof(v_cash_lines) <> 'null' THEN
        v_installment := v_allocation ? 'cash_paid_before';
        IF v_accounting_method IS DISTINCT FROM 'cash'
           OR v_invoice.journal_entry_id IS NOT NULL
           OR COALESCE(v_invoice.currency, 'SEK') <> 'SEK'
           OR (NOT v_installment
               AND (ROUND(COALESCE(v_invoice.paid_amount, 0) * 100) <> 0
                    OR (ROUND(COALESCE(v_invoice.remaining_amount, v_invoice.total) - v_alloc_amount, 2) <> 0
                        AND public.ore_settlement_residual(COALESCE(v_invoice.remaining_amount, v_invoice.total), v_alloc_amount) = 0))) THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
            'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
              'reason', 'not_an_unbooked_cash_invoice_paid_in_full'));
        END IF;
        IF v_installment THEN
          IF jsonb_typeof(v_allocation -> 'cash_paid_before') IS DISTINCT FROM 'number' THEN
            RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
              'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id, 'reason', 'cash_paid_before'));
          END IF;
          IF ROUND((v_allocation ->> 'cash_paid_before')::numeric * 100) <> ROUND(COALESCE(v_invoice.paid_amount, 0) * 100) THEN
            RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_INSTALLMENT_CHANGED',
              'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
                'cash_paid_before', (v_allocation ->> 'cash_paid_before')::numeric, 'paid_amount', COALESCE(v_invoice.paid_amount, 0)));
          END IF;
          IF ROUND(COALESCE(v_invoice.deduction_total, 0) * 100) <> 0
             OR EXISTS (SELECT 1 FROM public.invoice_items ii WHERE ii.invoice_id = v_invoice_id AND ii.deduction_type IS NOT NULL) THEN
            RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
              'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id, 'reason', 'installment_with_deduction'));
          END IF;
        END IF;
        IF jsonb_typeof(v_cash_lines) <> 'array' OR jsonb_array_length(v_cash_lines) = 0
           OR jsonb_array_length(v_cash_lines) > 50 THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
            'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id, 'reason', 'lines'));
        END IF;
        v_cash_net := 0;
        v_cash_line_index := 0;
        FOR v_cash_line IN
          SELECT value FROM jsonb_array_elements(v_cash_lines) WITH ORDINALITY AS t(value, n) ORDER BY n
        LOOP
          IF jsonb_typeof(v_cash_line) IS DISTINCT FROM 'object'
             OR jsonb_typeof(v_cash_line->'debit_amount') IS DISTINCT FROM 'number'
             OR jsonb_typeof(v_cash_line->'credit_amount') IS DISTINCT FROM 'number' THEN
            RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
              'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
                'line', v_cash_line_index, 'reason', 'line'));
          END IF;
          v_cash_debit := (v_cash_line->>'debit_amount')::numeric;
          v_cash_credit := (v_cash_line->>'credit_amount')::numeric;
          IF v_cash_debit < 0 OR v_cash_credit < 0
             OR v_cash_debit <> ROUND(v_cash_debit, 2) OR v_cash_credit <> ROUND(v_cash_credit, 2)
             OR (v_cash_debit > 0) = (v_cash_credit > 0) THEN
            RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
              'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
                'line', v_cash_line_index, 'reason', 'amount'));
          END IF;
          v_cash_account := v_cash_line->>'account_number';
          IF v_cash_account IS NULL OR v_cash_account !~ '^[0-9]{4}$' OR NOT EXISTS (
            SELECT 1 FROM public.chart_of_accounts
            WHERE company_id = p_company_id AND account_number = v_cash_account AND is_active
          ) THEN
            RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
              'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
                'line', v_cash_line_index, 'reason', 'account', 'account', v_cash_account));
          END IF;
          v_cash_net := v_cash_net + v_cash_credit - v_cash_debit;
          v_cash_line_index := v_cash_line_index + 1;
        END LOOP;
        IF ABS(v_cash_net - v_alloc_amount) >= 0.005 THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_INVALID',
            'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
              'reason', 'unbalanced', 'lines_net', v_cash_net, 'amount', v_alloc_amount));
        END IF;
        v_cash_count := v_cash_count + 1;
      ELSIF v_accounting_method = 'cash' AND v_invoice.journal_entry_id IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_METHOD_UNBOOKED_INVOICE',
          'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id));
      END IF;

      v_inv_remaining := COALESCE(v_invoice.remaining_amount, v_invoice.total);
      v_inv_currency := COALESCE(v_invoice.currency, 'SEK');
      v_inv_fx_rate := v_invoice.exchange_rate;

      IF v_inv_currency = 'SEK' THEN
        -- #1717: a sub-krona overshoot is öresavrundning (whole-krona
        -- settlement of an öre total), absorbed into 3740 below. Only an
        -- excess of >= 1.00 kr is a real overpayment. Mirrors
        -- planInvoicePayment (lib/invoices/apply-invoice-payment.ts).
        IF ROUND(v_alloc_amount - v_inv_remaining, 2) > 0
           AND public.ore_settlement_residual(v_inv_remaining, v_alloc_amount) = 0 THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_OVERSHOOT',
            'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
              'requested', v_alloc_amount, 'remaining', v_inv_remaining));
        END IF;
      ELSE
        IF v_inv_fx_rate IS NULL OR v_inv_fx_rate <= 0 OR v_inv_fx_rate >= 100000 THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FX_RATE_MISSING',
            'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
              'invoice_currency', v_inv_currency));
        END IF;
        v_booked_sek := public.document_clearing_sek(p_company_id, 'customer', v_invoice_id, v_inv_remaining, v_inv_fx_rate);
        IF public.fx_deviation_too_large(v_alloc_amount, v_booked_sek) THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FX_DEVIATION_TOO_LARGE',
            'details', jsonb_build_object('index', v_alloc_index, 'invoice_id', v_invoice_id,
              'allocation_amount', v_alloc_amount, 'expected_sek', v_booked_sek));
        END IF;
      END IF;

    ELSIF v_kind = 'supplier_invoice' THEN
      v_has_supplier := true;
      v_supplier_invoice_id := (v_allocation->>'supplier_invoice_id')::uuid;
      SELECT * INTO v_si_invoice FROM public.supplier_invoices
      WHERE id = v_supplier_invoice_id AND company_id = p_company_id FOR UPDATE;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_SUPPLIER_INVOICE_NOT_FOUND',
          'details', jsonb_build_object('index', v_alloc_index, 'supplier_invoice_id', v_supplier_invoice_id));
      END IF;
      IF v_si_invoice.status NOT IN ('registered', 'approved', 'overdue', 'partially_paid') THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_SUPPLIER_INVOICE_NOT_OPEN',
          'details', jsonb_build_object('index', v_alloc_index, 'supplier_invoice_id', v_supplier_invoice_id, 'status', v_si_invoice.status));
      END IF;

      v_inv_remaining := COALESCE(v_si_invoice.remaining_amount, v_si_invoice.total);
      v_inv_currency := v_si_invoice.currency;
      v_inv_fx_rate := v_si_invoice.exchange_rate;

      IF v_inv_currency = 'SEK' THEN
        -- #1717: same öresavrundning band as the customer side above.
        IF ROUND(v_alloc_amount - v_inv_remaining, 2) > 0
           AND public.ore_settlement_residual(v_inv_remaining, v_alloc_amount) = 0 THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_OVERSHOOT',
            'details', jsonb_build_object('index', v_alloc_index, 'supplier_invoice_id', v_supplier_invoice_id,
              'requested', v_alloc_amount, 'remaining', v_inv_remaining));
        END IF;
      ELSE
        IF v_inv_fx_rate IS NULL OR v_inv_fx_rate <= 0 OR v_inv_fx_rate >= 100000 THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FX_RATE_MISSING',
            'details', jsonb_build_object('index', v_alloc_index, 'supplier_invoice_id', v_supplier_invoice_id,
              'invoice_currency', v_inv_currency));
        END IF;
        v_booked_sek := public.document_clearing_sek(p_company_id, 'supplier', v_supplier_invoice_id, v_inv_remaining, v_inv_fx_rate);
        IF public.fx_deviation_too_large(v_alloc_amount, v_booked_sek) THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FX_DEVIATION_TOO_LARGE',
            'details', jsonb_build_object('index', v_alloc_index, 'supplier_invoice_id', v_supplier_invoice_id,
              'allocation_amount', v_alloc_amount, 'expected_sek', v_booked_sek));
        END IF;
      END IF;
    ELSE
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_INVALID_KIND',
        'details', jsonb_build_object('index', v_alloc_index, 'kind', v_kind));
    END IF;
    v_alloc_index := v_alloc_index + 1;
  END LOOP;

  IF v_has_customer AND v_has_supplier THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_MIXED_KINDS_UNSUPPORTED');
  END IF;

  -- One verifikat, one source type: every allocation books from
  -- p_cash_lines (invoice_cash_payment) or none does (invoice_paid), and
  -- every key names an allocation of this batch.
  IF v_cash_given AND (
       v_has_supplier
       OR v_cash_count <> jsonb_array_length(p_allocations)
       OR v_cash_count <> (SELECT count(*) FROM jsonb_object_keys(p_cash_lines))
     ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_CASH_LINES_MIXED',
      'details', jsonb_build_object('cash_allocations', v_cash_count,
        'allocations', jsonb_array_length(p_allocations)));
  END IF;

  -- Fee rows (20261028231700): a payment service's fee on the row, at most
  -- five, each a debit on an active class 6 cost account of this company's
  -- chart in whole öre. An exempt payment service (ML 10 kap. 33 §): no VAT
  -- line, and class 6 is read by no momsdeklaration ruta. The fees are
  -- smaller than the invoices they settle. SQL NULL or JSON null: no fees.
  IF p_fee_lines IS NOT NULL AND jsonb_typeof(p_fee_lines) <> 'null' THEN
    IF jsonb_typeof(p_fee_lines) <> 'array' OR jsonb_array_length(p_fee_lines) > 5 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FEE_INVALID',
        'details', jsonb_build_object('reason', 'at_most_five_rows'));
    END IF;
    FOR v_fee IN
      SELECT value FROM jsonb_array_elements(p_fee_lines) WITH ORDINALITY AS t(value, n) ORDER BY n
    LOOP
      IF jsonb_typeof(v_fee) IS DISTINCT FROM 'object'
         OR jsonb_typeof(v_fee->'amount') IS DISTINCT FROM 'number' THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FEE_INVALID',
          'details', jsonb_build_object('index', v_fee_index));
      END IF;
      v_fee_amount := (v_fee->>'amount')::numeric;
      IF v_fee_amount <= 0 OR v_fee_amount <> ROUND(v_fee_amount, 2) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FEE_INVALID',
          'details', jsonb_build_object('index', v_fee_index, 'amount', v_fee_amount));
      END IF;
      v_fee_account := v_fee->>'account';
      IF v_fee_account IS NULL OR v_fee_account !~ '^6[0-9]{3}$' OR NOT EXISTS (
        SELECT 1 FROM public.chart_of_accounts
        WHERE company_id = p_company_id AND account_number = v_fee_account AND is_active
      ) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FEE_ACCOUNT_INVALID',
          'details', jsonb_build_object('index', v_fee_index, 'account', v_fee_account));
      END IF;
      v_total_fees := v_total_fees + v_fee_amount;
      v_fee_index := v_fee_index + 1;
    END LOOP;
    IF v_total_fees >= v_total_allocated THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_FEE_TOO_LARGE',
        'details', jsonb_build_object('fees', v_total_fees, 'allocated', v_total_allocated));
    END IF;
  END IF;

  -- Rows from before (20261120150000, 20261124100000): an invoice the row
  -- also pays that was registered or issued before the company kept its books
  -- here, so it has no supplier_invoices or invoices row and its balance is
  -- in what the import brought. On a supplier batch each row is a debit on
  -- an active 244x account (the skuld in 2440); on a customer batch a credit
  -- on an active 151x account (the fordran in 1510). At most five rows, and
  -- at most five extra rows with the fee rows; each in whole öre. No VAT
  -- line: the moms was booked with the invoice. Not a fee, so not in the
  -- check above: a row from before may be larger than the invoices. The
  -- refusals name the side: BATCH_DEBT_* on a supplier batch,
  -- BATCH_RECEIVABLE_* on a customer batch. SQL NULL or JSON null: no rows.
  IF p_debt_lines IS NOT NULL AND jsonb_typeof(p_debt_lines) <> 'null' THEN
    v_debt_code := CASE WHEN v_has_customer THEN 'BATCH_RECEIVABLE' ELSE 'BATCH_DEBT' END;
    v_debt_pattern := CASE WHEN v_has_customer THEN '^151[0-9]$' ELSE '^244[0-9]$' END;
    IF jsonb_typeof(p_debt_lines) <> 'array' OR jsonb_array_length(p_debt_lines) > 5 THEN
      RETURN jsonb_build_object('ok', false, 'code', v_debt_code || '_INVALID',
        'details', jsonb_build_object('reason', 'at_most_five_rows'));
    END IF;
    IF v_fee_index + jsonb_array_length(p_debt_lines) > 5 THEN
      RETURN jsonb_build_object('ok', false, 'code', v_debt_code || '_INVALID',
        'details', jsonb_build_object('reason', 'at_most_five_extra_rows',
          'fees', v_fee_index, 'debts', jsonb_array_length(p_debt_lines)));
    END IF;
    FOR v_debt IN
      SELECT value FROM jsonb_array_elements(p_debt_lines) WITH ORDINALITY AS t(value, n) ORDER BY n
    LOOP
      IF jsonb_typeof(v_debt) IS DISTINCT FROM 'object'
         OR jsonb_typeof(v_debt->'amount') IS DISTINCT FROM 'number' THEN
        RETURN jsonb_build_object('ok', false, 'code', v_debt_code || '_INVALID',
          'details', jsonb_build_object('index', v_debt_index));
      END IF;
      v_debt_amount := (v_debt->>'amount')::numeric;
      IF v_debt_amount <= 0 OR v_debt_amount <> ROUND(v_debt_amount, 2) THEN
        RETURN jsonb_build_object('ok', false, 'code', v_debt_code || '_INVALID',
          'details', jsonb_build_object('index', v_debt_index, 'amount', v_debt_amount));
      END IF;
      v_debt_account := v_debt->>'account';
      IF v_debt_account IS NULL
         OR v_debt_account !~ v_debt_pattern
         OR NOT EXISTS (
           SELECT 1 FROM public.chart_of_accounts
           WHERE company_id = p_company_id AND account_number = v_debt_account AND is_active
         ) THEN
        RETURN jsonb_build_object('ok', false, 'code', v_debt_code || '_ACCOUNT_INVALID',
          'details', jsonb_build_object('index', v_debt_index, 'account', v_debt_account));
      END IF;
      v_total_debts := v_total_debts + v_debt_amount;
      v_debt_index := v_debt_index + 1;
    END LOOP;
  END IF;

  -- ROT/RUT payout rows (20261201233000): Skatteverket's payout of a begäran
  -- that reached the bank in the same deposit as the customers' payments.
  -- Each row names one begäran, the amount Skatteverket paid on it and the
  -- lines its payout books without the bank leg (the settle flow's own
  -- lines, buildRotRutPayoutLines in lib/bookkeeping/rot-rut-entries.ts):
  -- Cr 1513 for the share on 1513, Dr 3740 for the öre a fully paid begäran
  -- clears, and under kontantmetodens two steps Cr försäljning and utgående
  -- moms for the share the customer's payment left unbooked. Accepted only
  -- on a customer batch; at most ten begäran, each once, open (no settlement
  -- verifikat, not cancelled or rejected), locked in id order, paid exactly
  -- what Skatteverket decided (decided_total, else requested_total), none of
  -- its invoices allocated in the same batch, at most 200 lines
  -- (MAX_BATCH_ROT_RUT_PAYOUT_LINES) on 1513, a revenue account (3xxx) or an
  -- output VAT account (26xx), each active, one side, whole öre, crediting
  -- net exactly the amount. SQL NULL or JSON null: no payout rows.
  IF p_payout_lines IS NOT NULL AND jsonb_typeof(p_payout_lines) <> 'null' THEN
    IF NOT v_has_customer THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_CUSTOMER_ONLY');
    END IF;
    IF jsonb_typeof(p_payout_lines) <> 'array' OR jsonb_array_length(p_payout_lines) > 10 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVALID',
        'details', jsonb_build_object('reason', 'at_most_ten_requests'));
    END IF;
    FOR v_payout IN
      SELECT value FROM jsonb_array_elements(p_payout_lines) AS t(value)
      ORDER BY value->>'request_id'
    LOOP
      v_payout_id_text := CASE WHEN jsonb_typeof(v_payout) = 'object' THEN v_payout->>'request_id' END;
      IF v_payout_id_text IS NULL
         OR v_payout_id_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
         OR jsonb_typeof(v_payout->'amount') IS DISTINCT FROM 'number'
         OR jsonb_typeof(v_payout->'lines') IS DISTINCT FROM 'array'
         OR jsonb_array_length(v_payout->'lines') = 0 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVALID',
          'details', jsonb_build_object('index', v_payout_index, 'reason', 'row'));
      END IF;
      IF jsonb_array_length(v_payout->'lines') > 200 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_TOO_MANY_LINES',
          'details', jsonb_build_object('request_id', v_payout_id_text,
            'lines', jsonb_array_length(v_payout->'lines'), 'max', 200));
      END IF;
      IF lower(v_payout_id_text) = ANY(v_payout_seen) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVALID',
          'details', jsonb_build_object('request_id', v_payout_id_text, 'reason', 'duplicate_request'));
      END IF;
      v_payout_seen := array_append(v_payout_seen, lower(v_payout_id_text));
      v_payout_amount := (v_payout->>'amount')::numeric;
      IF v_payout_amount <= 0 OR v_payout_amount <> ROUND(v_payout_amount, 2) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVALID',
          'details', jsonb_build_object('request_id', v_payout_id_text, 'amount', v_payout_amount, 'reason', 'amount'));
      END IF;

      SELECT * INTO v_payout_request FROM public.rot_rut_payout_requests
      WHERE id = v_payout_id_text::uuid AND company_id = p_company_id FOR UPDATE;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_REQUEST_NOT_FOUND',
          'details', jsonb_build_object('request_id', v_payout_id_text));
      END IF;
      IF v_payout_request.settlement_journal_entry_id IS NOT NULL
         OR v_payout_request.status IN ('cancelled', 'rejected') THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_REQUEST_NOT_OPEN',
          'details', jsonb_build_object('request_id', v_payout_request.id, 'status', v_payout_request.status,
            'already_settled', v_payout_request.settlement_journal_entry_id IS NOT NULL));
      END IF;
      -- Skatteverket pays what it decided: the begäran's beslut, else what
      -- was requested (the set path's rule, settleRotRutPayoutRequestSet).
      IF ROUND(v_payout_amount, 2) <> ROUND(COALESCE(v_payout_request.decided_total, v_payout_request.requested_total), 2) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_AMOUNT',
          'details', jsonb_build_object('request_id', v_payout_request.id, 'amount', v_payout_amount,
            'expected_amount', ROUND(COALESCE(v_payout_request.decided_total, v_payout_request.requested_total), 2)));
      END IF;
      -- The customer's payment and Skatteverket's payout of one invoice are
      -- two events, each read by the other's rules (the payout recognition
      -- reads the payment verifikat): never in the same verifikat.
      IF EXISTS (
        SELECT 1 FROM public.rot_rut_payout_request_items it
        WHERE it.request_id = v_payout_request.id
          AND it.invoice_id IN (SELECT seen::uuid FROM unnest(v_seen_ids) AS seen)
      ) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVOICE_IN_BATCH',
          'details', jsonb_build_object('request_id', v_payout_request.id));
      END IF;

      v_payout_net := 0;
      v_payout_line_index := 0;
      FOR v_payout_line IN
        SELECT value FROM jsonb_array_elements(v_payout->'lines') WITH ORDINALITY AS t(value, n) ORDER BY n
      LOOP
        IF jsonb_typeof(v_payout_line) IS DISTINCT FROM 'object'
           OR jsonb_typeof(v_payout_line->'debit_amount') IS DISTINCT FROM 'number'
           OR jsonb_typeof(v_payout_line->'credit_amount') IS DISTINCT FROM 'number' THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVALID',
            'details', jsonb_build_object('request_id', v_payout_request.id, 'line', v_payout_line_index, 'reason', 'line'));
        END IF;
        v_payout_debit := (v_payout_line->>'debit_amount')::numeric;
        v_payout_credit := (v_payout_line->>'credit_amount')::numeric;
        IF v_payout_debit < 0 OR v_payout_credit < 0
           OR v_payout_debit <> ROUND(v_payout_debit, 2) OR v_payout_credit <> ROUND(v_payout_credit, 2)
           OR (v_payout_debit > 0) = (v_payout_credit > 0) THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVALID',
            'details', jsonb_build_object('request_id', v_payout_request.id, 'line', v_payout_line_index, 'reason', 'amount'));
        END IF;
        v_payout_account := v_payout_line->>'account_number';
        IF v_payout_account IS NULL OR v_payout_account !~ '^(1513|3[0-9]{3}|26[0-9]{2})$' OR NOT EXISTS (
          SELECT 1 FROM public.chart_of_accounts
          WHERE company_id = p_company_id AND account_number = v_payout_account AND is_active
        ) THEN
          RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_ACCOUNT_INVALID',
            'details', jsonb_build_object('request_id', v_payout_request.id, 'line', v_payout_line_index,
              'account', v_payout_account));
        END IF;
        IF v_payout_account = '1513' THEN v_payout_has_1513 := true; END IF;
        v_payout_net := v_payout_net + v_payout_credit - v_payout_debit;
        v_payout_line_index := v_payout_line_index + 1;
      END LOOP;
      IF ABS(v_payout_net - v_payout_amount) >= 0.005 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_INVALID',
          'details', jsonb_build_object('request_id', v_payout_request.id, 'reason', 'unbalanced',
            'lines_net', v_payout_net, 'amount', v_payout_amount));
      END IF;
      v_total_payouts := v_total_payouts + v_payout_amount;
      v_payout_index := v_payout_index + 1;
    END LOOP;

    -- Kontantmetodens two steps read an invoice's payment verifikat: a 1513
    -- line on it means the deduction share was booked on 1513 at payment
    -- (rot-rut-payout-recognition.ts, the year-end carry in
    -- kontantmetod-cutoff.ts). A payout's 1513 line in the verifikat that
    -- books the sale of an invoice with a deduction would make that invoice
    -- read so, and its own payout would later credit 1513 instead of booking
    -- the share's försäljning and moms. A sale whose own lines already debit
    -- 1513 (no two-step split for its rows) reads so anyway: only a sale
    -- without a 1513 line of its own is in the way.
    IF v_payout_has_1513 AND v_cash_count > 0 AND EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.company_id = p_company_id AND i.id IN (SELECT seen::uuid FROM unnest(v_seen_ids) AS seen)
        AND (ROUND(COALESCE(i.deduction_total, 0) * 100) <> 0
             OR EXISTS (SELECT 1 FROM public.invoice_items ii WHERE ii.invoice_id = i.id AND ii.deduction_type IS NOT NULL))
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(p_cash_lines -> i.id::text, '[]'::jsonb)) AS own(line)
          WHERE own.line ->> 'account_number' = '1513'
        )
    ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE');
    END IF;
  END IF;

  -- A payout is the invoices less the fees the provider withheld, plus the
  -- customer receivable from before that the row also pays, plus what
  -- Skatteverket paid on the begäran in the deposit; a payment is the
  -- invoices plus the fees the bank charged on top, plus the supplier debt
  -- from before that the row also pays.
  v_net_settled := CASE WHEN v_has_customer THEN v_total_allocated - v_total_fees + v_total_debts + v_total_payouts
                        ELSE v_total_allocated + v_total_fees + v_total_debts END;

  IF v_net_settled > v_tx_abs + 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_AMOUNT_EXCEEDS_TX',
      'details', jsonb_build_object('allocated', v_total_allocated, 'fees', v_total_fees, 'debts', v_total_debts,
        'rot_rut_payouts', v_total_payouts, 'tx_amount_abs', v_tx_abs));
  END IF;
  IF v_net_settled < v_tx_abs - 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_AMOUNT_BELOW_TX',
      'details', jsonb_build_object('allocated', v_total_allocated, 'fees', v_total_fees, 'debts', v_total_debts,
        'rot_rut_payouts', v_total_payouts, 'tx_amount_abs', v_tx_abs));
  END IF;

  IF v_has_customer AND v_tx.amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_DIRECTION_MISMATCH',
      'details', jsonb_build_object('expected', 'income', 'tx_amount', v_tx.amount));
  END IF;
  IF v_has_supplier AND v_tx.amount >= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_DIRECTION_MISMATCH',
      'details', jsonb_build_object('expected', 'expense', 'tx_amount', v_tx.amount));
  END IF;

  SELECT id, is_closed, locked_at INTO v_fiscal_period_id, v_period_is_closed, v_period_locked_at
  FROM public.fiscal_periods
  WHERE company_id = p_company_id AND v_tx.date BETWEEN period_start AND period_end
  ORDER BY period_start DESC LIMIT 1;
  IF v_fiscal_period_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_NO_FISCAL_PERIOD',
      'details', jsonb_build_object('tx_date', v_tx.date));
  END IF;
  IF v_period_is_closed OR v_period_locked_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BATCH_PERIOD_LOCKED',
      'details', jsonb_build_object('fiscal_period_id', v_fiscal_period_id,
        'is_closed', v_period_is_closed, 'locked_at', v_period_locked_at));
  END IF;

  -- One invoice: the header names it in the single-invoice match routes'
  -- wording (app/api/transactions/[id]/match-invoice and
  -- match-supplier-invoice), the name part left off when there is none.
  -- The customer invoice number is the one shown everywhere
  -- (invoiceDisplayNumber, lib/invoices/display.ts): a self-billed invoice
  -- has no own number, so its external_invoice_number. Two or more, or one
  -- with a row from before beside it (20261120150000, 20261124100000) or a
  -- ROT/RUT payout row (20261201233000), keep the samlingsverifikation wording.
  IF jsonb_array_length(p_allocations) = 1 AND v_total_debts = 0 AND v_total_payouts = 0 THEN
    IF v_has_customer THEN
      SELECT COALESCE(i.invoice_number, i.external_invoice_number), c.name
        INTO v_invoice_number, v_counterparty_name
      FROM public.invoices i LEFT JOIN public.customers c ON c.id = i.customer_id
      WHERE i.id = (p_allocations->0->>'invoice_id')::uuid AND i.company_id = p_company_id;
      v_entry_description := 'Inbetalning kundfaktura'
        || COALESCE(' ' || NULLIF(v_invoice_number, ''), '')
        || COALESCE(', ' || NULLIF(v_counterparty_name, ''), '');
    ELSE
      SELECT si.supplier_invoice_number, s.name INTO v_supplier_invoice_number, v_counterparty_name
      FROM public.supplier_invoices si LEFT JOIN public.suppliers s ON s.id = si.supplier_id
      WHERE si.id = (p_allocations->0->>'supplier_invoice_id')::uuid AND si.company_id = p_company_id;
      v_entry_description := 'Utbetalning leverantörsfaktura'
        || COALESCE(' ' || NULLIF(v_supplier_invoice_number, ''), '')
        || COALESCE(', ' || NULLIF(v_counterparty_name, ''), '');
    END IF;
  ELSE
    v_entry_description := CASE WHEN v_has_customer THEN 'Samlingsinbetalning ' || v_tx_date_short ELSE 'Samlingsbetalning ' || v_tx_date_short END;
  END IF;
  -- invoice_cash_payment: the source type the single cash match books, which
  -- the kontantmetod cut-off and the ROT/RUT payout recognition read.
  v_source_type := CASE WHEN v_cash_count > 0 THEN 'invoice_cash_payment'
                        WHEN v_has_customer THEN 'invoice_paid' ELSE 'supplier_invoice_paid' END;

  -- Voucher series: the company's default for this source_type, 'A' when
  -- there is no settings row, no key or no single A-Z letter. The rule
  -- createDraftEntry applies to every engine write
  -- (resolveDefaultSeriesForSource, lib/bookkeeping/voucher-series-resolver.ts).
  SELECT cs.default_voucher_series_per_source_type ->> v_source_type
    INTO v_series_raw
  FROM public.company_settings cs
  WHERE cs.company_id = p_company_id;
  IF v_series_raw ~ '^[A-Z]$' THEN
    v_voucher_series := v_series_raw;
  END IF;

  v_bank_context := public.capture_bank_booking_context(p_company_id, ARRAY[p_tx_id]);
  v_bank_account := v_bank_context #>> '{0,settlement_account}';

  INSERT INTO public.journal_entries
    (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
     entry_date, description, source_type, status, bank_booking_context)
  VALUES
    (v_journal_entry_id, v_caller, p_company_id, v_fiscal_period_id, 0, v_voucher_series,
     v_tx.date, v_entry_description, v_source_type, 'draft', v_bank_context);

  -- The posting port's events: sale.payment_received or
  -- purchase.paid, one per allocation. Linked to the draft
  -- before commit_journal_entry draws its number (20261018210000).
  PERFORM public.link_business_events_to_draft(
    p_company_id, v_journal_entry_id, p_event_ids, 'produced', p_event_mode);

  v_alloc_index := 0;
  FOR v_allocation IN
    SELECT value FROM jsonb_array_elements(p_allocations) AS t(value)
    ORDER BY COALESCE(value->>'invoice_id', value->>'supplier_invoice_id', '')
  LOOP
    v_alloc_amount := (v_allocation->>'amount')::numeric;

    IF v_has_customer THEN
      v_invoice_id := (v_allocation->>'invoice_id')::uuid;
      -- The number of the header above: a self-billed invoice has only the
      -- customer's (20261229155351).
      SELECT COALESCE(invoice_number, external_invoice_number), currency, exchange_rate, remaining_amount, total,
             public.coerce_dimensions_bag(default_dimensions), journal_entry_id
        INTO v_invoice_number, v_inv_currency, v_inv_fx_rate, v_inv_remaining, v_inv_total,
             v_doc_dims, v_inv_journal_entry_id
      FROM public.invoices
      WHERE id = v_invoice_id AND company_id = p_company_id;
      v_inv_remaining := COALESCE(v_inv_remaining, v_inv_total);
      v_inv_currency := COALESCE(v_inv_currency, 'SEK');
      v_inv_number_short := LEFT(COALESCE(v_invoice_number, ''), 32);

      IF v_cash_count > 0 THEN
        -- Kontantmetoden: the invoice's revenue, moms and öresavrundning
        -- lines as planned, each with its own dimensions (the invoice's bag
        -- merged per item by the builder), else the invoice's bag.
        FOR v_cash_line IN
          SELECT value FROM jsonb_array_elements(p_cash_lines -> v_invoice_id::text) WITH ORDINALITY AS t(value, n)
          ORDER BY n
        LOOP
          INSERT INTO public.journal_entry_lines
            (journal_entry_id, account_number, debit_amount, credit_amount, currency,
             sort_order, line_description, dimensions)
          VALUES
            (v_journal_entry_id, v_cash_line->>'account_number',
             (v_cash_line->>'debit_amount')::numeric, (v_cash_line->>'credit_amount')::numeric,
             'SEK', v_line_sort_order,
             LEFT(COALESCE(NULLIF(BTRIM(v_cash_line->>'line_description'), ''), 'Faktura ' || v_inv_number_short), 200),
             CASE WHEN jsonb_typeof(v_cash_line->'dimensions') = 'object'
               THEN public.coerce_dimensions_bag(v_cash_line->'dimensions') ELSE v_doc_dims END);
          v_line_sort_order := v_line_sort_order + 1;
        END LOOP;
      ELSIF v_inv_currency = 'SEK' THEN
        -- #1717: inside the öresavrundning band, clear the FULL remaining off
        -- 1510 so the invoice reaches 'paid' and let 3740 carry the residual.
        -- Customer short-paid = Dr 3740 (förlust); over-paid = Cr 3740
        -- (vinst), same polarity as buildInvoicePaymentClearingLines. The
        -- bank leg (tx_abs) is unchanged, so the entry stays balanced: the
        -- net credit of 1510 + 3740 equals the allocation exactly.
        v_ore_diff := public.ore_settlement_residual(v_inv_remaining, v_alloc_amount);
        -- 20261119090000: the öresavrundning the invoice's own verifikat
        -- already booked (1510 at the rounded "Att betala", the öre on 3740):
        -- the remainder less what 1510 carries, inside the öre band, else 0
        -- (bookedOreRounding over carriedSekOf). Read only on a settlement in
        -- full of an invoice with a verifikat and öre in its remainder or its
        -- total (hasOreToRound, 20261127121500): the total too, since a part
        -- payment can leave whole kronor open while 1510 still carries the
        -- issue's öre. 1510 then gives up what it carries and 3740 takes
        -- only the rest of the öre, so the rounding is not booked twice; a
        -- part allocation clears its own kronor.
        v_booked_ore := 0;
        IF (v_ore_diff <> 0 OR ROUND(v_alloc_amount, 2) = ROUND(v_inv_remaining, 2))
           AND v_inv_journal_entry_id IS NOT NULL
           AND ROUND(v_inv_remaining, 2) > 0.005
           AND (ROUND(v_inv_remaining, 2) <> TRUNC(ROUND(v_inv_remaining, 2))
                OR ROUND(COALESCE(v_inv_total, 0), 2) <> TRUNC(ROUND(COALESCE(v_inv_total, 0), 2))) THEN
          v_carried := public.document_carried_sek(p_company_id, 'customer', v_invoice_id);
          IF (v_carried ->> 'ok')::boolean THEN
            v_booked_ore := public.ore_settlement_residual(v_inv_remaining, (v_carried ->> 'sek')::numeric);
          END IF;
        END IF;
        IF v_ore_diff <> 0 OR v_booked_ore <> 0 THEN
          v_ore_diff := v_ore_diff - v_booked_ore;
          INSERT INTO public.journal_entry_lines
            (journal_entry_id, account_number, debit_amount, credit_amount, currency,
             sort_order, line_description, dimensions)
          VALUES
            (v_journal_entry_id, '1510', 0, ROUND(v_inv_remaining * 100) / 100 - v_booked_ore, 'SEK', v_line_sort_order,
             'Faktura ' || v_inv_number_short, v_doc_dims);
          v_line_sort_order := v_line_sort_order + 1;
          IF v_ore_diff > 0 THEN
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '3740', v_ore_diff, 0, 'SEK', v_line_sort_order,
               'Öresavrundning', v_doc_dims);
            v_line_sort_order := v_line_sort_order + 1;
          ELSIF v_ore_diff < 0 THEN
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '3740', 0, ABS(v_ore_diff), 'SEK', v_line_sort_order,
               'Öresavrundning', v_doc_dims);
            v_line_sort_order := v_line_sort_order + 1;
          END IF;
        ELSE
          INSERT INTO public.journal_entry_lines
            (journal_entry_id, account_number, debit_amount, credit_amount, currency,
             sort_order, line_description, dimensions)
          VALUES
            (v_journal_entry_id, '1510', 0, v_alloc_amount, 'SEK', v_line_sort_order,
             'Faktura ' || v_inv_number_short, v_doc_dims);
          v_line_sort_order := v_line_sort_order + 1;
        END IF;
      ELSE
        v_booked_sek := public.document_clearing_sek(p_company_id, 'customer', v_invoice_id, v_inv_remaining, v_inv_fx_rate);
        v_fx_diff := ROUND((v_booked_sek - v_alloc_amount) * 100) / 100;

        INSERT INTO public.journal_entry_lines
          (journal_entry_id, account_number, debit_amount, credit_amount, currency,
           sort_order, line_description, dimensions)
        VALUES
          (v_journal_entry_id, '1510', 0, v_booked_sek, 'SEK', v_line_sort_order,
           'Faktura ' || v_inv_number_short || ' (' || v_inv_currency || ')', v_doc_dims);
        v_line_sort_order := v_line_sort_order + 1;

        IF ABS(v_fx_diff) > 0.005 THEN
          IF v_fx_diff > 0 THEN
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '7960', v_fx_diff, 0, 'SEK', v_line_sort_order,
               'Valutakursförlust ' || v_inv_number_short, v_doc_dims);
          ELSE
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '3960', 0, ABS(v_fx_diff), 'SEK', v_line_sort_order,
               'Valutakursvinst ' || v_inv_number_short, v_doc_dims);
          END IF;
          v_line_sort_order := v_line_sort_order + 1;
        END IF;
      END IF;

    ELSE
      v_supplier_invoice_id := (v_allocation->>'supplier_invoice_id')::uuid;
      SELECT si.supplier_invoice_number, s.name, si.currency, si.exchange_rate,
             si.remaining_amount, si.total,
             public.coerce_dimensions_bag(si.default_dimensions)
        INTO v_supplier_invoice_number, v_supplier_name, v_inv_currency, v_inv_fx_rate,
             v_inv_remaining, v_inv_total, v_doc_dims
      FROM public.supplier_invoices si LEFT JOIN public.suppliers s ON s.id = si.supplier_id
      WHERE si.id = v_supplier_invoice_id AND si.company_id = p_company_id;
      v_inv_remaining := COALESCE(v_inv_remaining, v_inv_total);
      v_inv_number_short := LEFT(COALESCE(v_supplier_invoice_number, ''), 32);

      IF v_inv_currency = 'SEK' THEN
        -- #1717: supplier mirror of the customer branch above. Clear the FULL
        -- remaining off 2440; polarity per buildSupplierPaymentClearingLines:
        -- bank paid less than owed = Cr 3740 (vinst), more = Dr 3740
        -- (förlust).
        v_ore_diff := public.ore_settlement_residual(v_inv_remaining, v_alloc_amount);
        IF v_ore_diff <> 0 THEN
          INSERT INTO public.journal_entry_lines
            (journal_entry_id, account_number, debit_amount, credit_amount, currency,
             sort_order, line_description, dimensions)
          VALUES
            (v_journal_entry_id, '2440', ROUND(v_inv_remaining * 100) / 100, 0, 'SEK', v_line_sort_order,
             TRIM(BOTH ' - ' FROM COALESCE(v_supplier_name, '') || ' - ' || v_inv_number_short), v_doc_dims);
          v_line_sort_order := v_line_sort_order + 1;
          IF v_ore_diff > 0 THEN
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '3740', 0, v_ore_diff, 'SEK', v_line_sort_order,
               'Öresavrundning', v_doc_dims);
          ELSE
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '3740', ABS(v_ore_diff), 0, 'SEK', v_line_sort_order,
               'Öresavrundning', v_doc_dims);
          END IF;
          v_line_sort_order := v_line_sort_order + 1;
        ELSE
          INSERT INTO public.journal_entry_lines
            (journal_entry_id, account_number, debit_amount, credit_amount, currency,
             sort_order, line_description, dimensions)
          VALUES
            (v_journal_entry_id, '2440', v_alloc_amount, 0, 'SEK', v_line_sort_order,
             TRIM(BOTH ' - ' FROM COALESCE(v_supplier_name, '') || ' - ' || v_inv_number_short), v_doc_dims);
          v_line_sort_order := v_line_sort_order + 1;
        END IF;
      ELSE
        v_booked_sek := public.document_clearing_sek(p_company_id, 'supplier', v_supplier_invoice_id, v_inv_remaining, v_inv_fx_rate);
        v_fx_diff := ROUND((v_booked_sek - v_alloc_amount) * 100) / 100;

        INSERT INTO public.journal_entry_lines
          (journal_entry_id, account_number, debit_amount, credit_amount, currency,
           sort_order, line_description, dimensions)
        VALUES
          (v_journal_entry_id, '2440', v_booked_sek, 0, 'SEK', v_line_sort_order,
           TRIM(BOTH ' - ' FROM
             COALESCE(v_supplier_name, '') || ' - ' || v_inv_number_short
             || ' (' || v_inv_currency || ')'), v_doc_dims);
        v_line_sort_order := v_line_sort_order + 1;

        IF ABS(v_fx_diff) > 0.005 THEN
          IF v_fx_diff > 0 THEN
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '3960', 0, v_fx_diff, 'SEK', v_line_sort_order,
               'Valutakursvinst ' || v_inv_number_short, v_doc_dims);
          ELSE
            INSERT INTO public.journal_entry_lines
              (journal_entry_id, account_number, debit_amount, credit_amount, currency,
               sort_order, line_description, dimensions)
            VALUES
              (v_journal_entry_id, '7960', ABS(v_fx_diff), 0, 'SEK', v_line_sort_order,
               'Valutakursförlust ' || v_inv_number_short, v_doc_dims);
          END IF;
          v_line_sort_order := v_line_sort_order + 1;
        END IF;
      END IF;
    END IF;
    -- The bank leg below settles every allocation at once, so it carries a
    -- bag only when all settled documents carry the same one (a single
    -- allocation always does); documents with different bags leave it
    -- untagged. Every other line above belongs to exactly one document.
    IF v_alloc_index = 0 THEN
      v_bank_dims := v_doc_dims;
    ELSIF v_bank_dims IS DISTINCT FROM v_doc_dims THEN
      v_bank_dims := '{}'::jsonb;
    END IF;
    v_alloc_index := v_alloc_index + 1;
  END LOOP;

  -- A deposit that also carries a ROT/RUT payout is not one document's
  -- money: the bank leg (and the fee rows, which carry its bag) is untagged.
  IF v_total_payouts > 0 THEN
    v_bank_dims := '{}'::jsonb;
  END IF;

  -- The fee rows, a debit each on both sides (withheld from a payout, or
  -- added to a payment), in the order given, before the bank leg. Their text
  -- is the request's, else the single-invoice fee line's. A fee belongs to
  -- the row as a whole, so it carries the bank leg's bag.
  IF v_total_fees > 0 THEN
    FOR v_fee IN
      SELECT value FROM jsonb_array_elements(p_fee_lines) WITH ORDINALITY AS t(value, n) ORDER BY n
    LOOP
      INSERT INTO public.journal_entry_lines
        (journal_entry_id, account_number, debit_amount, credit_amount, currency,
         sort_order, line_description, dimensions)
      VALUES
        (v_journal_entry_id, v_fee->>'account', (v_fee->>'amount')::numeric, 0, 'SEK', v_line_sort_order,
         LEFT(COALESCE(NULLIF(BTRIM(v_fee->>'description'), ''), 'Avgift betaltjänst'), 100), v_bank_dims);
      v_line_sort_order := v_line_sort_order + 1;
    END LOOP;
  END IF;

  -- The rows from before (20261120150000, 20261124100000), in the order
  -- given, after the fee rows and before the bank leg: on a supplier batch a
  -- debit each on the 244x skuld, on a customer batch a credit each on the
  -- 151x fordran. Their text is the request's, else the side's default. The
  -- row belongs to none of the settled documents, so it carries no dimensions.
  IF v_total_debts > 0 THEN
    FOR v_debt IN
      SELECT value FROM jsonb_array_elements(p_debt_lines) WITH ORDINALITY AS t(value, n) ORDER BY n
    LOOP
      INSERT INTO public.journal_entry_lines
        (journal_entry_id, account_number, debit_amount, credit_amount, currency,
         sort_order, line_description, dimensions)
      VALUES
        (v_journal_entry_id, v_debt->>'account',
         CASE WHEN v_has_customer THEN 0 ELSE (v_debt->>'amount')::numeric END,
         CASE WHEN v_has_customer THEN (v_debt->>'amount')::numeric ELSE 0 END,
         'SEK', v_line_sort_order,
         LEFT(COALESCE(NULLIF(BTRIM(v_debt->>'description'), ''),
           CASE WHEN v_has_customer THEN 'Kundfordran från tidigare bokföring'
                ELSE 'Leverantörsskuld från tidigare bokföring' END), 100),
         '{}'::jsonb);
      v_line_sort_order := v_line_sort_order + 1;
    END LOOP;
  END IF;

  -- The ROT/RUT payout rows (20261201233000), in the order given, after the
  -- rows from before and before the bank leg: each begäran's lines as the
  -- settle flow books them, with their own text (else the payout's) and
  -- their own dimensions (else none: the payout settles no invoice here).
  IF v_total_payouts > 0 THEN
    FOR v_payout IN
      SELECT value FROM jsonb_array_elements(p_payout_lines) WITH ORDINALITY AS t(value, n) ORDER BY n
    LOOP
      FOR v_payout_line IN
        SELECT value FROM jsonb_array_elements(v_payout->'lines') WITH ORDINALITY AS t(value, n) ORDER BY n
      LOOP
        INSERT INTO public.journal_entry_lines
          (journal_entry_id, account_number, debit_amount, credit_amount, currency,
           sort_order, line_description, dimensions)
        VALUES
          (v_journal_entry_id, v_payout_line->>'account_number',
           (v_payout_line->>'debit_amount')::numeric, (v_payout_line->>'credit_amount')::numeric,
           'SEK', v_line_sort_order,
           LEFT(COALESCE(NULLIF(BTRIM(v_payout_line->>'line_description'), ''),
             'Utbetalning skattereduktion från Skatteverket'), 200),
           CASE WHEN jsonb_typeof(v_payout_line->'dimensions') = 'object'
             THEN public.coerce_dimensions_bag(v_payout_line->'dimensions') ELSE '{}'::jsonb END);
        v_line_sort_order := v_line_sort_order + 1;
      END LOOP;
    END LOOP;
  END IF;

  IF v_has_customer THEN
    INSERT INTO public.journal_entry_lines
      (journal_entry_id, account_number, debit_amount, credit_amount, currency,
       sort_order, line_description, dimensions)
    VALUES
      (v_journal_entry_id, v_bank_account, v_tx_abs, 0, 'SEK', v_line_sort_order,
       'Inbetalning ' || v_tx_date_short, v_bank_dims);
  ELSE
    INSERT INTO public.journal_entry_lines
      (journal_entry_id, account_number, debit_amount, credit_amount, currency,
       sort_order, line_description, dimensions)
    VALUES
      (v_journal_entry_id, v_bank_account, 0, v_tx_abs, 'SEK', v_line_sort_order,
       'Utbetalning ' || v_tx_date_short, v_bank_dims);
  END IF;

  -- WHO: the actor the application door passes (commitMatchBatchAllocation),
  -- stamped by commit_journal_entry like any other commit.
  SELECT voucher_number INTO v_voucher_number FROM public.commit_journal_entry(p_company_id, v_journal_entry_id, NULL, NULL, p_actor_type, p_actor_label);

  v_alloc_index := 0;
  FOR v_allocation IN
    SELECT value FROM jsonb_array_elements(p_allocations) AS t(value)
    ORDER BY COALESCE(value->>'invoice_id', value->>'supplier_invoice_id', '')
  LOOP
    v_alloc_amount := (v_allocation->>'amount')::numeric;

    IF v_has_customer THEN
      v_invoice_id := (v_allocation->>'invoice_id')::uuid;
      SELECT * INTO v_invoice FROM public.invoices
      WHERE id = v_invoice_id AND company_id = p_company_id;

      IF COALESCE(v_invoice.currency, 'SEK') = 'SEK' THEN
        -- #1717: inside the öresavrundning band the invoice settles in full
        -- (the 3740 line carries the difference), so the payment records the
        -- FULL remaining: paid_amount accumulates it, remaining lands on 0
        -- and the status flips to 'paid'. Same convention as
        -- planInvoicePayment.
        v_inv_remaining := ROUND(COALESCE(v_invoice.remaining_amount, v_invoice.total) * 100) / 100;
        IF public.ore_settlement_residual(v_inv_remaining, v_alloc_amount) <> 0 THEN
          v_paid_in_inv_currency := v_inv_remaining;
        ELSE
          v_paid_in_inv_currency := v_alloc_amount;
        END IF;
        v_payment_rate := NULL;        -- same-currency: no FX context
      ELSE
        v_paid_in_inv_currency := COALESCE(v_invoice.remaining_amount, v_invoice.total);
        -- Round-3: effective payment-day rate. SEK_paid / foreign_remaining.
        IF v_paid_in_inv_currency > 0 THEN
          v_payment_rate := ROUND((v_alloc_amount / v_paid_in_inv_currency) * 1000000) / 1000000;
        ELSE
          v_payment_rate := NULL;
        END IF;
      END IF;

      v_new_paid := ROUND((COALESCE(v_invoice.paid_amount, 0) + v_paid_in_inv_currency) * 100) / 100;
      v_new_remaining := GREATEST(0,
        ROUND((COALESCE(v_invoice.remaining_amount, v_invoice.total) - v_paid_in_inv_currency) * 100) / 100);
      v_new_status := CASE WHEN v_new_remaining <= 0.005 THEN 'paid' ELSE 'partially_paid' END;

      UPDATE public.invoices SET status = v_new_status,
        paid_at = CASE WHEN v_new_status = 'paid' THEN
          ((v_tx.date::timestamp + interval '12 hours') AT TIME ZONE 'UTC')
        ELSE paid_at END,
        paid_amount = v_new_paid, remaining_amount = v_new_remaining, updated_at = v_now
      WHERE id = v_invoice_id AND company_id = p_company_id;

      -- An installment (20261229155351) leaves on its row what it booked per
      -- account: the verifikat holds other invoices' sales on the same
      -- accounts, and the next installment is checked against what this one
      -- recognised (checkPriorCashRecognition, lib/bookkeeping/invoice-entries.ts).
      INSERT INTO public.invoice_payments
        (user_id, company_id, invoice_id, payment_date, amount, currency, exchange_rate,
         payment_exchange_rate, journal_entry_id, transaction_id, link_basis, link_evidence, cash_installment)
      VALUES
        (v_caller, p_company_id, v_invoice_id, v_tx.date, v_paid_in_inv_currency, v_invoice.currency,
         v_invoice.exchange_rate, v_payment_rate, v_journal_entry_id, p_tx_id,
         public.resolve_link_basis('user_confirmed', p_actor_type), NULL,
         CASE WHEN v_cash_count > 0 AND v_allocation ? 'cash_paid_before' THEN jsonb_build_object(
           'journal_entry_id', v_journal_entry_id,
           'net_credit', (
             SELECT jsonb_object_agg(per_account.account, per_account.net)
             FROM (
               SELECT own.line ->> 'account_number' AS account,
                      SUM((own.line ->> 'credit_amount')::numeric - (own.line ->> 'debit_amount')::numeric) AS net
               FROM jsonb_array_elements(p_cash_lines -> v_invoice_id::text) AS own(line)
               GROUP BY own.line ->> 'account_number'
             ) AS per_account)) END)
      RETURNING id INTO v_payment_id;

      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'kind', 'customer_invoice', 'invoice_id', v_invoice_id, 'payment_id', v_payment_id,
        'status', v_new_status, 'paid_amount', v_new_paid, 'remaining_amount', v_new_remaining,
        'amount', v_alloc_amount,
        'cross_currency', COALESCE(v_invoice.currency, 'SEK') <> 'SEK'));
    ELSE
      v_supplier_invoice_id := (v_allocation->>'supplier_invoice_id')::uuid;
      SELECT * INTO v_si_invoice FROM public.supplier_invoices
      WHERE id = v_supplier_invoice_id AND company_id = p_company_id;

      IF v_si_invoice.currency = 'SEK' THEN
        -- #1717: supplier mirror of the customer branch above.
        v_inv_remaining := ROUND(COALESCE(v_si_invoice.remaining_amount, v_si_invoice.total) * 100) / 100;
        IF public.ore_settlement_residual(v_inv_remaining, v_alloc_amount) <> 0 THEN
          v_paid_in_inv_currency := v_inv_remaining;
        ELSE
          v_paid_in_inv_currency := v_alloc_amount;
        END IF;
        v_payment_rate := NULL;
      ELSE
        v_paid_in_inv_currency := COALESCE(v_si_invoice.remaining_amount, v_si_invoice.total);
        IF v_paid_in_inv_currency > 0 THEN
          v_payment_rate := ROUND((v_alloc_amount / v_paid_in_inv_currency) * 1000000) / 1000000;
        ELSE
          v_payment_rate := NULL;
        END IF;
      END IF;

      v_new_paid := ROUND((COALESCE(v_si_invoice.paid_amount, 0) + v_paid_in_inv_currency) * 100) / 100;
      v_new_remaining := GREATEST(0,
        ROUND((COALESCE(v_si_invoice.remaining_amount, v_si_invoice.total) - v_paid_in_inv_currency) * 100) / 100);
      v_new_status := CASE WHEN v_new_remaining <= 0.005 THEN 'paid' ELSE 'partially_paid' END;

      UPDATE public.supplier_invoices SET status = v_new_status,
        paid_at = CASE WHEN v_new_status = 'paid' THEN
          ((v_tx.date::timestamp + interval '12 hours') AT TIME ZONE 'UTC')
        ELSE paid_at END,
        paid_amount = v_new_paid, remaining_amount = v_new_remaining,
        payment_journal_entry_id = v_journal_entry_id, updated_at = v_now
      WHERE id = v_supplier_invoice_id AND company_id = p_company_id;

      INSERT INTO public.supplier_invoice_payments
        (user_id, company_id, supplier_invoice_id, payment_date, amount, currency, exchange_rate,
         payment_exchange_rate, journal_entry_id, transaction_id, link_basis, link_evidence)
      VALUES
        (v_caller, p_company_id, v_supplier_invoice_id, v_tx.date, v_paid_in_inv_currency,
         v_si_invoice.currency, v_si_invoice.exchange_rate, v_payment_rate, v_journal_entry_id, p_tx_id,
         public.resolve_link_basis('user_confirmed', p_actor_type), NULL)
      RETURNING id INTO v_payment_id;

      v_results := v_results || jsonb_build_array(jsonb_build_object(
        'kind', 'supplier_invoice', 'supplier_invoice_id', v_supplier_invoice_id,
        'payment_id', v_payment_id, 'status', v_new_status, 'paid_amount', v_new_paid,
        'remaining_amount', v_new_remaining, 'amount', v_alloc_amount,
        'cross_currency', v_si_invoice.currency <> 'SEK'));
    END IF;
    v_alloc_index := v_alloc_index + 1;
  END LOOP;

  -- Each begäran the row paid points at the verifikat, with the settle
  -- flow's own writes (attachSettlementVoucher in lib/invoices/rot-rut-settle.ts,
  -- link_rot_rut_payout_voucher): paid when Skatteverket paid what was
  -- requested, else partially_paid; the beslut recorded when it was not;
  -- a fully paid begäran mirrors requested_amount onto its items. The rows
  -- are locked above, so no other settlement lands in between. A reversal
  -- of the verifikat releases them (release_rot_rut_settlement_on_reversal).
  IF v_total_payouts > 0 THEN
    FOR v_payout IN
      SELECT value FROM jsonb_array_elements(p_payout_lines) WITH ORDINALITY AS t(value, n) ORDER BY n
    LOOP
      v_payout_amount := (v_payout->>'amount')::numeric;
      SELECT * INTO v_payout_request FROM public.rot_rut_payout_requests
      WHERE id = (v_payout->>'request_id')::uuid AND company_id = p_company_id;
      v_payout_status := CASE WHEN v_payout_amount >= v_payout_request.requested_total THEN 'paid' ELSE 'partially_paid' END;
      UPDATE public.rot_rut_payout_requests
      SET settlement_journal_entry_id = v_journal_entry_id,
          status = v_payout_status,
          decided_total = COALESCE(decided_total, v_payout_amount),
          decided_at = COALESCE(decided_at, v_now)
      WHERE id = v_payout_request.id AND company_id = p_company_id;
      IF v_payout_status = 'paid' THEN
        UPDATE public.rot_rut_payout_request_items
        SET decided_amount = requested_amount
        WHERE request_id = v_payout_request.id
          AND decided_amount IS DISTINCT FROM requested_amount;
      END IF;
      v_payout_results := v_payout_results || jsonb_build_array(jsonb_build_object(
        'request_id', v_payout_request.id, 'status', v_payout_status, 'amount', v_payout_amount));
    END LOOP;
  END IF;

  UPDATE public.transactions SET journal_entry_id = v_journal_entry_id, is_business = TRUE,
    reconciliation_method = NULL,
    link_basis = public.resolve_link_basis('user_confirmed', p_actor_type), link_evidence = NULL,
    invoice_id = CASE WHEN jsonb_array_length(p_allocations) = 1 AND v_has_customer AND ABS(v_net_settled - v_tx_abs) < 0.005
           AND v_total_debts = 0 AND v_total_payouts = 0
      THEN (p_allocations->0->>'invoice_id')::uuid ELSE NULL END,
    supplier_invoice_id = CASE WHEN jsonb_array_length(p_allocations) = 1 AND v_has_supplier AND ABS(v_net_settled - v_tx_abs) < 0.005
           AND v_total_debts = 0
      THEN (p_allocations->0->>'supplier_invoice_id')::uuid ELSE NULL END,
    potential_invoice_id = NULL, potential_supplier_invoice_id = NULL,
    potential_rot_rut_payout_request_id = CASE WHEN v_total_payouts > 0 THEN NULL ELSE potential_rot_rut_payout_request_id END,
    updated_at = v_now WHERE id = p_tx_id AND company_id = p_company_id;

  RETURN jsonb_build_object('ok', true, 'journal_entry_id', v_journal_entry_id,
    'voucher_series', v_voucher_series, 'voucher_number', v_voucher_number,
    'tx_id', p_tx_id, 'allocations', v_results, 'total_allocated', v_total_allocated,
    'total_fees', v_total_fees, 'total_debts', v_total_debts, 'cash_method', v_cash_count > 0, 'leftover', 0,
    'total_rot_rut_payouts', v_total_payouts, 'rot_rut_payouts', v_payout_results);
END;
$function$;

COMMENT ON FUNCTION public.match_batch_allocate(uuid, jsonb, uuid, uuid, text, text, jsonb, jsonb, jsonb, jsonb, uuid[], text) IS
  'Books one bank transaction against N invoices/supplier invoices in a single samlingsverifikat. Sub-krona differences between an allocation and the invoice remaining are absorbed to 3740 (öresavrundning) so the invoice settles fully. p_fee_lines (20261028231700): at most five exempt payment-service fees, each a debit on an active class 6 account with no VAT; the invoices less the fees (customer) or plus the fees (supplier) equal the bank row, and the fees are smaller than the invoices. Every line belonging to one allocation (1510/2440, 3740, 3960/7960) carries that document''s default_dimensions (coerce_dimensions_bag); the bank line and the fee lines carry the bag only when every settled document shares it. p_user_id is honored only for service_role callers (the pending-operations commit path); every other caller resolves from its own auth.uid(). Not callable by anon. p_event_ids (the posting port''s sale.payment_received or purchase.paid events, one per allocation) are linked to the samlingsverifikat before its number is drawn; p_event_mode strict makes a refused link fail the booking, anything else logs it (20261018210200). p_cash_lines (20261031100700): kontantmetoden, an object keyed by customer invoice id with the revenue, moms and öresavrundning lines of an unbooked SEK invoice paid in full (the single cash match''s entry without its bank leg); every allocation or none, the lines crediting net exactly the allocation; the verifikat then takes source_type invoice_cash_payment. One installment of such an invoice (20261229155351) is an allocation with cash_paid_before, what was paid on it before: its lines are its share of the sale, booked only while the invoice still has that paid_amount (else BATCH_CASH_INSTALLMENT_CHANGED) and never on an invoice with a deduction, and its payment row gets cash_installment. Without lines an unbooked invoice of a kontantmetoden company is refused (BATCH_CASH_METHOD_UNBOOKED_INVOICE). A row a posted verifikat books (the pointer or a bank_line link) answers BATCH_TX_ALREADY_BOOKED and an ignored row BANK_ROW_IGNORED, as decideBankRowRebooking reads them (20261101023500). A foreign row answers BATCH_FOREIGN_CURRENCY, as bulk_book_transactions and create_expense_payout_batch; a foreign invoice is cleared at what the ledger carries (document_clearing_sek), öresavrundning is ore_settlement_residual and the limit on a kursdifferens fx_deviation_too_large (20261101120200). A SEK customer invoice whose issue verifikat booked the öresavrundning clears what 1510 carries on a settlement in full, and 3740 takes only the rest of the öre, as bookedOreRounding (20261119090000). p_debt_lines (20261120150000, 20261124100000): the rows from before, at most five (and five extra rows with the fee rows), each with no VAT, for an invoice the row also pays that was registered or issued before the company kept its books here: on a supplier batch a debit on an active 244x account (the invoices plus the fees plus the rows equal the bank row; refusals BATCH_DEBT_*), on a customer batch a credit on an active 151x account (the invoices less the fees plus the rows equal the bank row; refusals BATCH_RECEIVABLE_*); not a fee, so a row may be larger than the invoices; such a verifikat keeps the samlings header and does not link the row to its one invoice. p_payout_lines (20261201233000): on a customer batch only, at most ten ROT/RUT begäran Skatteverket paid in the same deposit, each open, paid exactly its decided_total (else requested_total), none of its invoices allocated in the batch, with the settle flow''s lines without the bank leg (at most 200, on 1513, 3xxx or 26xx, active, crediting net the amount; more refuse BATCH_ROT_RUT_TOO_MANY_LINES); a 1513 line is refused beside the kontantmetoden sale of an invoice with a deduction whose own lines carry no 1513 line (BATCH_ROT_RUT_1513_WITH_DEDUCTION_SALE); the invoices less the fees plus the rows from before plus the payouts equal the bank row; each begäran is pointed at the verifikat (paid or partially_paid, its beslut recorded, a fully paid one mirrored onto its items); such a verifikat keeps the samlings header and does not link the row to its one invoice.';

NOTIFY pgrst, 'reload schema';
