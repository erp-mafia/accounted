-- pg-test: tests/pg/link-supplier-invoice-below-zero.pg.test.ts
-- A supplier invoice below zero settles on the 244x credit.
--
-- THE GAP: a supplier invoice whose rows net below zero (a
-- leverantörskreditfaktura keyed in as an invoice; Kreditera credits only a
-- whole invoice) is registered Dr 2440 / Cr cost / Cr 2641
-- (supplierInvoiceRegistrationLines). It is settled by a 244x CREDIT: the
-- money the supplier pays back (Dr 1930 / Cr 2440), or a set-off inside a
-- payment verifikat. Nothing could link it:
--   - supplier_invoice_settlement_side() answered ap_debit (a 244x debit)
--     for every invoice with a registration verifikat, whatever its sign;
--   - link_supplier_invoice_to_voucher read the remainder as it is stored,
--     below zero, and refused the invoice as fully paid before looking at
--     the voucher.
-- So the invoice stayed open with a negative remainder for good, while the
-- ledger could already hold the verifikat that settled it.
--
-- THE RULE NOW, still in one place:
--   supplier_invoice_settlement_side(): a third answer, ap_credit = the 244x
--     credit, for an invoice whose total is below zero and that is not a
--     flagged credit note (a flagged one is never a payable: its row holds
--     magnitudes and remaining_amount 0). A kontantmetod invoice with no
--     registration verifikat keeps bank_credit, as before.
--   link_supplier_invoice_to_voucher: reads the side first. On ap_credit the
--     remainder is read above zero (v_sign = -1), so every guard, sum and
--     capacity check is the one the debit side runs, on magnitudes. What is
--     written carries the invoice's sign: the payment row's amount,
--     paid_amount and remaining_amount are negative, so remaining = total -
--     paid holds as it does for every other invoice. Capacity counts each
--     side's own rows (negative rows on the credit side, positive on the
--     other), so one verifikat that pays an invoice and sets off a credit
--     settles each once. A foreign invoice whose 244x credit is in kronor
--     only is refused (the kursdifferens verifikat is written for a skuld
--     only). A supplier invoice's registration verifikat (it credits 244x
--     for that invoice's own skuld) settles no credit. The answer's
--     payment_amount and remaining_amount carry the sign.
--   unlink_supplier_invoice_from_voucher: gives a negative row back on the
--     magnitudes and keeps the invoice's sign; partially_paid when anything
--     is left paid, either sign.
--   delete_last_voucher: reverts a negative row the same way (paid stays at
--     or below zero for a credit, at or above zero for everything else).
--     Built on the body of 20261208200000 (a deleted correction of a
--     registration releases the invoice; a storno whose invoice was booked
--     again is refused), which is kept as it is.
--   attach_supplier_invoice_settlement_voucher: its capacity on the 244x
--     debit or 19xx credit counts only rows above zero; a negative row uses
--     the 244x credit, the other side of the verifikat.
--
-- The four functions are the installed definitions (20261114070000,
-- 20261112100000, 20261208200000 and 20261101045830) with only these edits;
-- signatures, grants, locks, codes and every other guard are unchanged. On
-- the ap_debit and bank_credit sides v_sign is 1 and nothing changes: no
-- payment row below zero existed before this migration. The TypeScript twin and matcher read the same side
-- (lib/invoices/supplier-settlement-side.ts, supplier-voucher-matching.ts).

CREATE OR REPLACE FUNCTION public.supplier_invoice_settlement_side(
  p_supplier_invoice_id uuid,
  p_company_id uuid
)
RETURNS TABLE (settlement_side text, account_prefix text, entry_side text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT
    CASE WHEN s.cash_unbooked THEN 'bank_credit'
         WHEN s.below_zero THEN 'ap_credit'
         ELSE 'ap_debit' END,
    CASE WHEN s.cash_unbooked THEN '19' ELSE '244' END,
    CASE WHEN s.cash_unbooked OR s.below_zero THEN 'credit' ELSE 'debit' END
  FROM (
    SELECT (COALESCE(cs.accounting_method, 'accrual') = 'cash'
            AND si.registration_journal_entry_id IS NULL) AS cash_unbooked,
           (si.total < 0 AND NOT COALESCE(si.is_credit_note, false)) AS below_zero
    FROM public.supplier_invoices si
    LEFT JOIN public.company_settings cs ON cs.company_id = si.company_id
    WHERE si.id = p_supplier_invoice_id
      AND si.company_id = p_company_id
  ) s
$$;

COMMENT ON FUNCTION public.supplier_invoice_settlement_side(uuid, uuid) IS
  'The single definition of which line of a posted verifikat settles a supplier invoice: bank_credit (19xx credit) for a kontantmetod company''s invoice with no registration verifikat; ap_credit (244x credit) for an invoice whose total is below zero and that is not a flagged credit note, a leverantörskreditfaktura keyed in as an invoice, settled by the money paid back or a set-off (20261210002000); ap_debit (244x debit) otherwise. Read by link_supplier_invoice_to_voucher and by the TypeScript candidate matcher, so the two cannot disagree. SECURITY INVOKER: RLS decides which invoices a caller can ask about; no row means the invoice is not visible.';

CREATE OR REPLACE FUNCTION public.link_supplier_invoice_to_voucher(p_supplier_invoice_id uuid, p_journal_entry_id uuid, p_user_id uuid, p_company_id uuid, p_notes text DEFAULT NULL::text, p_amount numeric DEFAULT NULL::numeric, p_actor_type text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text, p_event_ids uuid[] DEFAULT NULL::uuid[], p_event_mode text DEFAULT NULL::text, p_link_basis text DEFAULT 'user_confirmed'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_invoice RECORD;
  v_voucher RECORD;
  -- The voucher's settlement side, in the invoice's currency: the 244x debit
  -- (ap_debit) or the 19xx credit (bank_credit).
  v_matched_total numeric := 0;
  v_line_currency text;
  v_remaining numeric;
  v_payment_amount numeric;
  v_new_paid numeric;
  v_new_remaining numeric;
  v_new_status text;
  v_is_fully_paid boolean;
  v_now timestamptz := now();
  v_payment_id uuid;
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_acting_user uuid := p_user_id;
  -- Which side settles this invoice: supplier_invoice_settlement_side().
  v_settlement_side text;
  v_account_prefix text;
  v_entry_side text;
  v_no_side_code text;
  -- bank_credit only: the verifikat books a purchase, so a credit on the
  -- owner's private funds (2018, 2893) settles as a 19xx credit does
  -- (supplier_invoice_voucher_books_purchase, crm#1817).
  v_books_purchase boolean := false;
  -- Unit resolution (20260726140000).
  v_invoice_currency text;
  v_unreadable_count integer := 0;
  v_unreadable_currency text;
  -- SEK-booked settlement fallback (20260830140000).
  v_readable_count integer := 0;
  v_sek_side_total numeric := 0;
  v_foreign_label_count integer := 0;
  v_booked_sek numeric;
  v_fx_diff numeric := 0;
  v_fx_fallback boolean := false; -- the fallback read the voucher
  v_fx_settled boolean := false;  -- ... and a residual verifikat is due (ap_debit only)
  v_payment_rate numeric;     -- round-6 effective rate (traceability)
  v_fx_account text;
  v_fx_entry_id uuid;
  v_fx_voucher_number int;
  v_fiscal_period_id uuid;
  v_period_is_closed boolean;
  v_period_locked_at timestamptz;
  v_inv_number_short text;
  -- Capacity of the voucher's settlement side, on both sides: what payment
  -- rows for other invoices have already used of it.
  v_used numeric := 0;
  v_used_other_currency integer := 0;
  v_used_rows integer := 0;
  v_side_total numeric;  -- the settlement side before v_used is taken off
  -- The caller's stated share of the voucher (p_amount, öre-rounded), or NULL.
  v_amount numeric;
  v_doc_dims jsonb;  -- the invoice's bag (coerce_dimensions_bag), on both residual legs
  -- 1, or -1 on the ap_credit side (an invoice below zero): every guard and
  -- sum works on magnitudes, and v_sign gives what is written the invoice's
  -- own sign (20261210002000).
  v_sign numeric := 1;
BEGIN
  -- Tenant guard (mirrors 20260611140000): anon/authenticated may only act on
  -- their own companies; service_role / direct access bypasses. NULL-safe
  -- caller_is_company_member() form.
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF NOT public.caller_is_company_member(p_company_id) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_INVOICE_NOT_FOUND');
    END IF;
    -- Attribution: the JWT sub is authoritative for user-session callers:
    -- p_user_id cannot point the payment row at someone else.
    v_acting_user := coalesce(
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid,
      p_user_id
    );
  END IF;

  IF p_notes IS NOT NULL AND char_length(p_notes) > 2000 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'LINK_SI_VOUCHER_NOTES_TOO_LONG',
      'details', jsonb_build_object('max_length', 2000, 'length', char_length(p_notes))
    );
  END IF;

  -- A stated share is an amount of money in the invoice's currency: positive
  -- to the öre. Refused before any lock is taken, like the note above.
  IF p_amount IS NOT NULL THEN
    v_amount := ROUND(p_amount * 100) / 100;
    IF v_amount <= 0 OR v_amount = 'NaN'::numeric THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_AMOUNT_INVALID',
        'details', jsonb_build_object('amount', p_amount));
    END IF;
  END IF;

  PERFORM public.lock_cash_account_company(p_company_id);

  -- Serialise on the verifikat first, then on the invoice row: the same key
  -- and the same order as attach_supplier_invoice_settlement_voucher, so two
  -- invoices reaching for one voucher cannot both pass the capacity check and
  -- the two functions cannot deadlock each other.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('si-settlement-voucher:' || COALESCE(p_journal_entry_id::text, ''), 0)
  );

  SELECT * INTO v_invoice
  FROM public.supplier_invoices
  WHERE id = p_supplier_invoice_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_INVOICE_NOT_FOUND');
  END IF;

  IF v_invoice.status NOT IN ('registered', 'approved', 'overdue', 'partially_paid') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID',
      'details', jsonb_build_object('status', v_invoice.status));
  END IF;

  -- Which side of a voucher settles this invoice, read before the remainder
  -- (20261210002000). The invoice row was found above, so the function always
  -- answers; the COALESCE keeps the historical side if it ever did not. On
  -- ap_credit (an invoice below zero) the remainder is what the supplier
  -- still owes back, read above zero like any other remainder.
  SELECT s.settlement_side, s.account_prefix, s.entry_side
    INTO v_settlement_side, v_account_prefix, v_entry_side
  FROM public.supplier_invoice_settlement_side(p_supplier_invoice_id, p_company_id) s;
  v_settlement_side := COALESCE(v_settlement_side, 'ap_debit');
  v_account_prefix := COALESCE(v_account_prefix, '244');
  v_entry_side := COALESCE(v_entry_side, 'debit');
  v_sign := CASE WHEN v_settlement_side = 'ap_credit' THEN -1 ELSE 1 END;

  v_remaining := v_sign * COALESCE(v_invoice.remaining_amount, v_invoice.total - COALESCE(v_invoice.paid_amount, 0));
  IF v_remaining <= 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID');
  END IF;

  SELECT * INTO v_voucher
  FROM public.journal_entries
  WHERE id = p_journal_entry_id AND company_id = p_company_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_VOUCHER_NOT_FOUND');
  END IF;

  IF v_voucher.status <> 'posted' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_NOT_POSTED',
      'details', jsonb_build_object('status', v_voucher.status));
  END IF;

  v_no_side_code := CASE v_settlement_side
                      WHEN 'bank_credit' THEN 'LINK_SI_VOUCHER_NO_BANK_CREDIT'
                      WHEN 'ap_credit' THEN 'LINK_SI_VOUCHER_NO_AP_CREDIT'
                      ELSE 'LINK_SI_VOUCHER_NO_AP_DEBIT' END;

  IF v_voucher.source_type IN ('opening_balance', 'storno') THEN
    RETURN jsonb_build_object('ok', false, 'code', v_no_side_code,
      'details', jsonb_build_object('source_type', v_voucher.source_type));
  END IF;

  -- On ap_credit: a supplier invoice's registration verifikat credits 244x
  -- for that invoice's own skuld, so it settles no credit. Linking it would
  -- mark the credit settled while the other invoice stays open
  -- (20261210002000).
  IF v_settlement_side = 'ap_credit' AND (
       v_voucher.source_type = 'supplier_invoice_registered'
       OR EXISTS (
         SELECT 1 FROM public.supplier_invoices r
         WHERE r.company_id = p_company_id
           AND r.registration_journal_entry_id = p_journal_entry_id
       )
     ) THEN
    RETURN jsonb_build_object('ok', false, 'code', v_no_side_code,
      'details', jsonb_build_object('source_type', v_voucher.source_type, 'reason', 'registration_verifikat'));
  END IF;

  -- A purchase the owner paid privately credits the owner's funds, not 19xx.
  -- That credit counts only on a verifikat that books a purchase, so an
  -- owner's deposit or loan (Dr 19xx / Cr 2018 or 2893) is never a payment.
  IF v_settlement_side = 'bank_credit' THEN
    v_books_purchase := public.supplier_invoice_voucher_books_purchase(
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'account_number', l.account_number,
                'debit_amount', l.debit_amount,
                'credit_amount', l.credit_amount)), '[]'::jsonb)
         FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = p_journal_entry_id),
      ARRAY(SELECT DISTINCT it.account_number
              FROM public.supplier_invoice_items it
             WHERE it.supplier_invoice_id = p_supplier_invoice_id
               AND it.account_number IS NOT NULL)
    );
  END IF;

  -- Sum the settlement side, EXPRESSED IN THE INVOICE'S CURRENCY.
  -- `supplier_invoices.currency` is NOT NULL DEFAULT 'SEK', but the COALESCE
  -- keeps this symmetric with the customer side.
  v_invoice_currency := COALESCE(v_invoice.currency, 'SEK');

  IF v_invoice_currency = 'SEK' THEN
    -- The ledger column is kronor already.
    SELECT COALESCE(SUM(CASE WHEN v_entry_side = 'credit' THEN credit_amount ELSE debit_amount END), 0),
           MAX(currency)
      INTO v_matched_total, v_line_currency
    FROM public.journal_entry_lines
    WHERE journal_entry_id = p_journal_entry_id
      AND public.supplier_invoice_settlement_line(v_settlement_side, account_number, v_books_purchase)
      AND (CASE WHEN v_entry_side = 'credit' THEN credit_amount ELSE debit_amount END) > 0;
  ELSE
    -- Foreign supplier invoice. The three extra aggregates feed the SEK-booked
    -- settlement fallback; the readable gate counts LINES (a readable line
    -- with amount_in_currency = 0 must disable the fallback).
    SELECT
      COALESCE(SUM(ABS(l.amount_in_currency)) FILTER (
        WHERE l.currency = v_invoice_currency AND l.amount_in_currency IS NOT NULL
      ), 0),
      MAX(l.currency) FILTER (
        WHERE l.currency = v_invoice_currency AND l.amount_in_currency IS NOT NULL
      ),
      COUNT(*) FILTER (
        WHERE l.currency IS DISTINCT FROM v_invoice_currency OR l.amount_in_currency IS NULL
      ),
      MIN(l.currency) FILTER (
        WHERE l.currency IS DISTINCT FROM v_invoice_currency OR l.amount_in_currency IS NULL
      ),
      COUNT(*) FILTER (
        WHERE l.currency = v_invoice_currency AND l.amount_in_currency IS NOT NULL
      ),
      COALESCE(SUM(CASE WHEN v_entry_side = 'credit' THEN l.credit_amount ELSE l.debit_amount END) FILTER (
        WHERE COALESCE(l.currency, 'SEK') = 'SEK'
      ), 0),
      COUNT(*) FILTER (
        WHERE (l.currency IS DISTINCT FROM v_invoice_currency OR l.amount_in_currency IS NULL)
          AND COALESCE(l.currency, 'SEK') <> 'SEK'
      )
      INTO v_matched_total, v_line_currency, v_unreadable_count, v_unreadable_currency,
           v_readable_count, v_sek_side_total, v_foreign_label_count
    FROM public.journal_entry_lines l
    WHERE l.journal_entry_id = p_journal_entry_id
      AND public.supplier_invoice_settlement_line(v_settlement_side, l.account_number, v_books_purchase)
      AND (CASE WHEN v_entry_side = 'credit' THEN l.credit_amount ELSE l.debit_amount END) > 0;

    IF COALESCE(v_unreadable_count, 0) > 0 THEN
      -- A stated share needs the voucher's side in the invoice's currency.
      -- The fallback below reads a kronor voucher as the payment of the
      -- invoice's WHOLE remainder and books the kursdifferens from that; the
      -- kronor behind a part of it are not in the books, so a share would
      -- book a kursdifferens on a guess. Answered before the fallback, so the
      -- caller reads why and not a deviation the share itself produced.
      IF v_amount IS NOT NULL THEN
        RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
          'details', jsonb_build_object(
            'invoice_currency', v_invoice.currency,
            'line_currency', v_unreadable_currency,
            'reason', 'amount_needs_invoice_currency'
          ));
      END IF;
      -- An invoice below zero: a kronor-only 244x credit is not read as the
      -- return of its whole remainder. The kursdifferens verifikat below is
      -- written for a skuld (ap_debit) only, so the residual would stay on
      -- 244x. Refused, nothing booked (20261210002000).
      IF v_settlement_side = 'ap_credit' THEN
        RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
          'details', jsonb_build_object(
            'invoice_currency', v_invoice.currency,
            'line_currency', v_unreadable_currency,
            'reason', 'credit_needs_invoice_currency'
          ));
      END IF;
      IF COALESCE(v_readable_count, 0) = 0
         AND COALESCE(v_foreign_label_count, 0) = 0
         AND v_sek_side_total > 0
         AND v_invoice.exchange_rate IS NOT NULL
         AND v_invoice.exchange_rate > 0
         AND v_invoice.exchange_rate < 100000
      THEN
        v_sek_side_total := ROUND(v_sek_side_total * 100) / 100;
        v_booked_sek := ROUND(v_remaining * v_invoice.exchange_rate * 100) / 100;
        IF ABS(v_sek_side_total - v_booked_sek) > v_booked_sek * 0.10 THEN
          RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
            'details', jsonb_build_object(
              'invoice_currency', v_invoice.currency,
              'line_currency', v_unreadable_currency,
              'reason', 'fx_deviation_too_large',
              'expected_sek', v_booked_sek,
              'voucher_sek', v_sek_side_total
            ));
        END IF;
        v_fx_fallback := true;
        -- A residual verifikat is due only where a skuld was carried at the
        -- invoice rate, which is the ap_debit side. On bank_credit the link
        -- settles the full remaining and writes no bookkeeping at all.
        v_fx_settled := (v_settlement_side = 'ap_debit');
        v_fx_diff := ROUND((v_booked_sek - v_sek_side_total) * 100) / 100;
        v_matched_total := ROUND(v_remaining * 100) / 100;
        -- The rate is stamped on the row only where a residual is trued up
        -- against 244x. On a link row the column reads as "settled through the
        -- FX fallback, a residual verifikat may exist" (that is how an undo has
        -- to read it), so a bank_credit row, which can never have one, leaves
        -- it NULL. Nothing is lost: the rate is the verifikat's 19xx credit
        -- over the row's amount.
        IF v_fx_settled THEN
          v_payment_rate := ROUND((v_sek_side_total / v_remaining) * 1000000) / 1000000;
        END IF;
      ELSE
        RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
          'details', jsonb_build_object(
            'invoice_currency', v_invoice.currency,
            'line_currency', v_unreadable_currency
          ));
      END IF;
    END IF;
  END IF;

  v_matched_total := ROUND(v_matched_total * 100) / 100;

  IF v_matched_total <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', v_no_side_code);
  END IF;

  -- Label guard: a counterparty discriminator, not a unit check. Compares the
  -- RESOLVED currency on both sides.
  IF COALESCE(v_line_currency, v_invoice_currency) IS DISTINCT FROM v_invoice_currency THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
      'details', jsonb_build_object('invoice_currency', v_invoice.currency, 'line_currency', v_line_currency));
  END IF;

  IF v_settlement_side = 'bank_credit' THEN
    -- The row this link writes is dated at the verifikat. A posted payable
    -- cut-off whose year end is on or after both the verifikat and the invoice
    -- counted this invoice as a skuld: see 20260921084700, same predicate.
    IF EXISTS (
      SELECT 1
      FROM public.kontantmetod_cutoff_entries k
      JOIN public.journal_entries cje ON cje.id = k.journal_entry_id
      JOIN public.fiscal_periods fp ON fp.id = k.fiscal_period_id
      WHERE k.company_id = p_company_id
        AND k.kind = 'payable'
        AND cje.status = 'posted'
        AND fp.period_end >= v_voucher.entry_date
        AND fp.period_end >= v_invoice.invoice_date
    ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED',
        'details', jsonb_build_object(
          'voucher_date', v_voucher.entry_date,
          'invoice_date', v_invoice.invoice_date
        ));
    END IF;
  END IF;

  -- Capacity, on both sides: what the settlement side has left after the rows
  -- that already point at this verifikat for OTHER invoices, whichever path
  -- wrote them. One verifikat may pay several invoices, but its rows can never
  -- add up to more than the side they settle against. This invoice's own row
  -- is left to the already-linked guard below, so a repeated link keeps its
  -- own answer. A row of an invoice below zero is negative and uses the 244x
  -- credit; every other row is positive and uses the debit (or 19xx credit)
  -- side: each side counts only its own rows, as magnitudes (20261210002000).
  SELECT
    COALESCE(SUM(v_sign * p.amount) FILTER (WHERE COALESCE(p.currency, 'SEK') = v_invoice_currency
                                              AND SIGN(p.amount) = v_sign), 0),
    COUNT(*) FILTER (WHERE COALESCE(p.currency, 'SEK') <> v_invoice_currency),
    COUNT(*)
    INTO v_used, v_used_other_currency, v_used_rows
  FROM public.supplier_invoice_payments p
  WHERE p.company_id = p_company_id
    AND p.journal_entry_id = p_journal_entry_id
    AND p.supplier_invoice_id <> p_supplier_invoice_id;

  IF v_fx_fallback AND v_used_rows > 0 THEN
    -- The kronor voucher was read as settling THIS invoice's full remaining;
    -- it cannot also be the payment of another one.
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_FULLY_ALLOCATED',
      'details', jsonb_build_object('linked_rows', v_used_rows));
  END IF;
  IF v_used_other_currency > 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
      'details', jsonb_build_object(
        'invoice_currency', v_invoice.currency,
        'reason', 'voucher_settles_other_currency'
      ));
  END IF;
  v_used := ROUND(v_used * 100) / 100;
  v_side_total := v_matched_total;
  IF v_matched_total - v_used <= 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_FULLY_ALLOCATED',
      'details', jsonb_build_object(
        v_settlement_side, v_side_total,
        'already_linked', v_used));
  END IF;
  -- From here on v_matched_total is what the voucher has LEFT.
  v_matched_total := ROUND((v_matched_total - v_used) * 100) / 100;

  -- Both sides are now in the invoice's currency.
  IF v_amount IS NULL THEN
    -- No stated share: nothing is split on a guess. What the voucher has left
    -- must fit inside the invoice's remainder.
    IF v_matched_total > v_remaining + 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
        'details', jsonb_build_object(
          v_settlement_side, v_matched_total,
          'remaining', ROUND(v_remaining * 100) / 100));
    END IF;
  ELSE
    -- A stated share: bounded by the invoice's remainder and by what the
    -- voucher has left. The rest of the voucher stays available.
    IF v_amount > v_remaining + 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
        'details', jsonb_build_object(
          'amount', v_amount,
          'remaining', ROUND(v_remaining * 100) / 100));
    END IF;
    IF v_amount > v_matched_total + 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_AMOUNT_EXCEEDS_VOUCHER',
        'details', jsonb_build_object(
          'amount', v_amount,
          'available', v_matched_total,
          v_settlement_side, v_side_total,
          'already_linked', v_used));
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.supplier_invoice_payments
    WHERE company_id = p_company_id
      AND supplier_invoice_id = p_supplier_invoice_id
      AND journal_entry_id = p_journal_entry_id
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_ALREADY_LINKED');
  END IF;

  -- Book the FX residual as its OWN verifikat, after every guard (ap_debit
  -- side only: v_fx_settled is never true on bank_credit). Supplier polarity
  -- per match_batch_allocate: paid less SEK than booked = gain (Cr 3960), paid
  -- more = loss (Dr 7960).
  IF v_fx_settled AND ABS(v_fx_diff) > 0.005 THEN
    SELECT l.account_number INTO v_fx_account
    FROM public.journal_entry_lines l
    WHERE l.journal_entry_id = p_journal_entry_id
      AND l.account_number LIKE '244%'
      AND l.debit_amount > 0
    ORDER BY l.debit_amount DESC, l.account_number ASC
    LIMIT 1;

    SELECT fp.id, fp.is_closed, fp.locked_at
      INTO v_fiscal_period_id, v_period_is_closed, v_period_locked_at
    FROM public.fiscal_periods fp
    WHERE fp.company_id = p_company_id
      AND v_voucher.entry_date BETWEEN fp.period_start AND fp.period_end
    ORDER BY fp.period_start DESC
    LIMIT 1;

    IF v_fiscal_period_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
        'details', jsonb_build_object(
          'invoice_currency', v_invoice.currency,
          'reason', 'fx_residual_no_fiscal_period',
          'entry_date', v_voucher.entry_date
        ));
    END IF;
    IF v_period_is_closed OR v_period_locked_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_CURRENCY_MISMATCH',
        'details', jsonb_build_object(
          'invoice_currency', v_invoice.currency,
          'reason', 'fx_residual_period_locked',
          'fiscal_period_id', v_fiscal_period_id
        ));
    END IF;

    v_inv_number_short := LEFT(COALESCE(v_invoice.supplier_invoice_number, ''), 32);
    -- Both residual legs belong to this one invoice, so both carry its
    -- dimension bag, as every leg of the TypeScript payment voucher does
    -- (createSupplierInvoicePaymentEntry): the kursdifferens stays inside
    -- the project's or cost centre's result.
    v_doc_dims := public.coerce_dimensions_bag(v_invoice.default_dimensions);
    v_fx_entry_id := gen_random_uuid();
    INSERT INTO public.journal_entries
      (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
       entry_date, description, source_type, status)
    VALUES
      (v_fx_entry_id, v_acting_user, p_company_id, v_fiscal_period_id, 0, 'A',
       v_voucher.entry_date, 'Valutakursdifferens leverantörsfaktura ' || v_inv_number_short,
       'supplier_invoice_paid', 'draft');

    -- The posting port's events: purchase.paid of the invoice. Linked to the draft
    -- before commit_journal_entry draws its number (20261018210000).
    PERFORM public.link_business_events_to_draft(
      p_company_id, v_fx_entry_id, p_event_ids, 'produced', p_event_mode);

    IF v_fx_diff > 0 THEN
      -- Paid less than the booked liability: gain. Dr 244x / Cr 3960.
      INSERT INTO public.journal_entry_lines
        (journal_entry_id, account_number, debit_amount, credit_amount, currency,
         sort_order, line_description, dimensions)
      VALUES
        (v_fx_entry_id, v_fx_account, v_fx_diff, 0, 'SEK', 0,
         'Leverantörsfaktura ' || v_inv_number_short || ' (' || v_invoice_currency || ')', v_doc_dims),
        (v_fx_entry_id, '3960', 0, v_fx_diff, 'SEK', 1,
         'Valutakursvinst ' || v_inv_number_short, v_doc_dims);
    ELSE
      -- Paid more than the booked liability: loss. Dr 7960 / Cr 244x.
      INSERT INTO public.journal_entry_lines
        (journal_entry_id, account_number, debit_amount, credit_amount, currency,
         sort_order, line_description, dimensions)
      VALUES
        (v_fx_entry_id, '7960', ABS(v_fx_diff), 0, 'SEK', 0,
         'Valutakursförlust ' || v_inv_number_short, v_doc_dims),
        (v_fx_entry_id, v_fx_account, 0, ABS(v_fx_diff), 'SEK', 1,
         'Leverantörsfaktura ' || v_inv_number_short || ' (' || v_invoice_currency || ')', v_doc_dims);
    END IF;

    -- WHO: the actor the application door passes
    -- (commitSupplierInvoiceVoucherLink).
    SELECT voucher_number INTO v_fx_voucher_number
    FROM public.commit_journal_entry(p_company_id, v_fx_entry_id, NULL, NULL, p_actor_type, p_actor_label);
  END IF;

  -- The stated share, or all the voucher has left; never more than the
  -- invoice's remainder or the voucher's capacity (the half-öre tolerance of
  -- the guards above is clamped away here).
  v_payment_amount := LEAST(COALESCE(v_amount, v_matched_total), v_matched_total, ROUND(v_remaining * 100) / 100);
  v_new_remaining := GREATEST(0, ROUND((v_remaining - v_payment_amount) * 100) / 100);
  v_new_paid := ROUND((COALESCE(v_invoice.paid_amount, 0) + v_sign * v_payment_amount) * 100) / 100;
  v_is_fully_paid := v_new_remaining <= 0.005;
  v_new_status := CASE WHEN v_is_fully_paid THEN 'paid' ELSE 'partially_paid' END;

  UPDATE public.supplier_invoices
  SET status = v_new_status,
      paid_at = CASE WHEN v_is_fully_paid THEN
        ((v_voucher.entry_date::timestamp + interval '12 hours') AT TIME ZONE 'UTC')
      ELSE paid_at END,
      paid_amount = v_new_paid,
      remaining_amount = v_sign * v_new_remaining,
      updated_at = v_now
  WHERE id = p_supplier_invoice_id;

  -- payment_exchange_rate: effective settlement rate on the SEK-booked
  -- fallback of the ap_debit side (settled_sek / remaining), NULL on every
  -- other path, the bank_credit side included.
  INSERT INTO public.supplier_invoice_payments (
    user_id, company_id, supplier_invoice_id, payment_date, amount, currency,
    payment_exchange_rate, journal_entry_id, transaction_id, notes,
    link_basis, link_evidence
  ) VALUES (
    v_acting_user, p_company_id, p_supplier_invoice_id, v_voucher.entry_date,
    v_sign * v_payment_amount, v_invoice_currency, v_payment_rate, p_journal_entry_id, NULL, p_notes,
    public.resolve_link_basis(p_link_basis, p_actor_type), NULL
  )
  RETURNING id INTO v_payment_id;

  RETURN jsonb_build_object(
    'ok', true,
    'payment_id', v_payment_id,
    'invoice_status', v_new_status,
    'paid_amount', v_new_paid,
    'remaining_amount', v_sign * v_new_remaining,
    'payment_amount', v_sign * v_payment_amount,
    'journal_entry_id', p_journal_entry_id,
    'currency', v_invoice_currency,
    'settlement_side', v_settlement_side,
    'voucher_remaining', ROUND((v_matched_total - v_payment_amount) * 100) / 100,
    'fx_settled_sek', CASE WHEN v_fx_settled THEN v_sek_side_total END,
    'fx_residual_sek', CASE WHEN v_fx_settled THEN v_fx_diff END,
    'fx_journal_entry_id', v_fx_entry_id,
    'fx_voucher_number', v_fx_voucher_number
  );
END;
$function$;

COMMENT ON FUNCTION public.link_supplier_invoice_to_voucher(uuid, uuid, uuid, uuid, text, numeric, text, text, uuid[], text, text) IS
  'Link a posted verifikat to an OPEN supplier invoice as its payment. The settlement side comes from supplier_invoice_settlement_side(): the 244x debit, or the 19xx credit for a kontantmetod company''s invoice with no registration verifikat. On that side a credit on the owner''s private funds (2018, 2893) settles too, on a verifikat that books a purchase (supplier_invoice_settlement_line(), supplier_invoice_voucher_books_purchase(), 20261114070000). The amount is resolved in the INVOICE''S currency (raw ledger column on SEK, ABS(amount_in_currency) on a foreign one). A foreign invoice paid by a plain-SEK voucher (within 10% of remaining * exchange_rate) is treated as fully settled; on the 244x side the FX residual is booked as its own verifikat to 3960 / 7960, both lines carrying the invoice''s default_dimensions (coerce_dimensions_bag), on the 19xx side nothing is booked. On both sides the voucher''s settlement side is reduced by payment rows that already point at it for other invoices: one verifikat may pay several invoices, never for more than it holds. p_amount states this invoice''s share (invoice currency, bounded by the invoice''s remainder and by what the voucher has left; not on the SEK-booked fallback); without it what the voucher has left must fit inside the remainder. On the 19xx side a posted kontantmetod cut-off the row would contradict refuses. For an ALREADY settled invoice use attach_supplier_invoice_settlement_voucher. p_event_ids (the posting port''s purchase.paid event) are linked to the kursdifferens verifikat before its number is drawn, when one is posted; p_event_mode strict makes a refused link fail the call, anything else logs it (20261018210400). p_link_basis is the basis the door names for the payment row, resolved against the actor: user_confirmed unless a rule or an import made the pair (20261101045830). An invoice below zero (supplier_invoice_settlement_side() = ap_credit) settles on a 244x CREDIT, the money the supplier pays back or a set-off: its remainder is read above zero, the payment row, paid_amount and remaining_amount carry its sign, capacity counts each side''s own rows, and a kronor-only credit on a foreign one is refused (20261210002000).';

CREATE OR REPLACE FUNCTION public.unlink_supplier_invoice_from_voucher(
  p_company_id uuid,
  p_user_id uuid,
  p_supplier_invoice_id uuid,
  p_payment_id uuid
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_acting_user uuid := p_user_id;
  v_invoice RECORD;
  v_payment RECORD;
  v_voucher RECORD;
  v_entry_id uuid;
  v_amount numeric;
  v_total numeric;
  v_remaining numeric;
  v_new_paid numeric;
  v_new_remaining numeric;
  v_new_status text;
  -- The row's sign: -1 for a row of an invoice below zero (20261210002000).
  v_sign numeric := 1;
  v_cleared_tags integer := 0;
  v_document_on_voucher boolean := false;
BEGIN
  -- Tenant guard, as in link_supplier_invoice_to_voucher: anon/authenticated
  -- may only act on their own companies and answer for themselves.
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF NOT public.caller_is_company_member(p_company_id) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_FOUND');
    END IF;
    v_acting_user := coalesce(
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid,
      p_user_id
    );
  END IF;

  IF p_payment_id IS NULL OR p_supplier_invoice_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_FOUND');
  END IF;

  PERFORM public.lock_cash_account_company(p_company_id);

  -- The verifikat the row points at names the advisory lock, so it is read
  -- once before the locks and checked again under them.
  SELECT p.journal_entry_id INTO v_entry_id
  FROM public.supplier_invoice_payments p
  WHERE p.id = p_payment_id
    AND p.company_id = p_company_id
    AND p.supplier_invoice_id = p_supplier_invoice_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_FOUND');
  END IF;

  -- Verifikat first, then the invoice row: the link's key and the link's order.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('si-settlement-voucher:' || COALESCE(v_entry_id::text, ''), 0)
  );

  SELECT * INTO v_invoice
  FROM public.supplier_invoices
  WHERE id = p_supplier_invoice_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_FOUND');
  END IF;

  SELECT * INTO v_payment
  FROM public.supplier_invoice_payments
  WHERE id = p_payment_id
    AND company_id = p_company_id
    AND supplier_invoice_id = p_supplier_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_FOUND');
  END IF;
  -- The row was re-pointed between the read and the locks: the advisory lock
  -- taken above is not the one for the verifikat it names now.
  IF v_payment.journal_entry_id IS DISTINCT FROM v_entry_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_FOUND');
  END IF;

  -- ===== Refusals: nothing below this block runs unless all of them pass =====

  IF v_payment.transaction_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_A_LINK',
      'details', jsonb_build_object('reason', 'bank_transaction'));
  END IF;

  IF v_payment.journal_entry_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_A_LINK',
      'details', jsonb_build_object('reason', 'no_voucher'));
  END IF;

  SELECT id, source_type, source_id, voucher_series, voucher_number, entry_date
    INTO v_voucher
  FROM public.journal_entries
  WHERE id = v_payment.journal_entry_id AND company_id = p_company_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_NOT_A_LINK',
      'details', jsonb_build_object('reason', 'no_voucher'));
  END IF;

  -- A kvittning: the set-off row points at this payment row, and its storno
  -- (reverse_counterparty_setoff) is what gives both invoices back.
  IF v_voucher.source_type = 'counterparty_setoff'
     OR EXISTS (
       SELECT 1 FROM public.counterparty_setoffs cs
       WHERE cs.company_id = p_company_id
         AND cs.supplier_invoice_payment_id = p_payment_id
     ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_SETOFF');
  END IF;

  -- attach_supplier_invoice_settlement_voucher marks every row it writes with
  -- this prefix. Such a row explains a settlement that already stood: it
  -- never moved paid_amount, so taking the amount back would be wrong.
  IF v_payment.notes LIKE 'settlement-evidence%' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_SETTLEMENT_EVIDENCE');
  END IF;

  -- The payment's own verifikat: undone by its storno, which reverts the
  -- invoice (payment-sync.ts, delete_last_voucher).
  IF v_voucher.source_type IN ('invoice_paid', 'invoice_cash_payment',
                               'supplier_invoice_paid', 'supplier_invoice_cash_payment',
                               'expense_claim')
     OR v_invoice.payment_journal_entry_id = v_payment.journal_entry_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_PAYMENT_VOUCHER',
      'details', jsonb_build_object(
        'source_type', v_voucher.source_type,
        'voucher_series', v_voucher.voucher_series,
        'voucher_number', v_voucher.voucher_number));
  END IF;

  -- A foreign-currency link may have booked a kursdifferens verifikat
  -- (3960 / 7960) beside the row. That verifikat is not undone here, so the
  -- whole case is refused: the row's rate is the marker the link leaves, the
  -- currency the wider net around it.
  IF COALESCE(v_invoice.currency, 'SEK') <> 'SEK'
     OR COALESCE(v_payment.currency, 'SEK') <> 'SEK'
     OR v_payment.payment_exchange_rate IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_FOREIGN_CURRENCY',
      'details', jsonb_build_object(
        'invoice_currency', v_invoice.currency,
        'payment_currency', v_payment.currency));
  END IF;

  -- Only an invoice the link still holds settled. A credited (or disputed)
  -- invoice has moved on, and its status is not this function's to rewrite.
  IF v_invoice.status NOT IN ('paid', 'partially_paid') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_INVOICE_NOT_SETTLED',
      'details', jsonb_build_object('status', v_invoice.status));
  END IF;

  -- A posted kontantmetod cut-off for a year ending on E counted this invoice
  -- as paid when the invoice is dated on or before E and this row is too.
  -- Taking the row away would make a recomputation disagree with that posted
  -- verifikat. Same predicate as the link (20261011153000) and the attach
  -- (20260921084700); the cut-off is corrected first.
  IF EXISTS (
    SELECT 1
    FROM public.kontantmetod_cutoff_entries k
    JOIN public.journal_entries cje ON cje.id = k.journal_entry_id
    JOIN public.fiscal_periods fp ON fp.id = k.fiscal_period_id
    WHERE k.company_id = p_company_id
      AND k.kind = 'payable'
      AND cje.status = 'posted'
      AND fp.period_end >= v_payment.payment_date
      AND fp.period_end >= v_invoice.invoice_date
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNLINK_SI_VOUCHER_CUTOFF_ALREADY_POSTED',
      'details', jsonb_build_object(
        'payment_date', v_payment.payment_date,
        'invoice_date', v_invoice.invoice_date));
  END IF;

  -- ===== The undo =====

  v_amount := ROUND(COALESCE(v_payment.amount, 0) * 100) / 100;
  v_total := ROUND(COALESCE(v_invoice.total, 0) * 100) / 100;
  v_remaining := COALESCE(v_invoice.remaining_amount, v_invoice.total - COALESCE(v_invoice.paid_amount, 0));

  -- The link added the row's amount to paid_amount and took it off
  -- remaining_amount; this takes it back the same way. Never below zero paid,
  -- never more left than the invoice's total. On a row of an invoice below
  -- zero (a negative row, 20261210002000) the same holds for the magnitudes,
  -- and the result keeps the invoice's sign.
  v_sign := CASE WHEN v_amount < 0 THEN -1 ELSE 1 END;
  v_new_paid := v_sign * GREATEST(0, ROUND((v_sign * COALESCE(v_invoice.paid_amount, 0) - v_sign * v_amount) * 100) / 100);
  v_new_remaining := v_sign * LEAST(v_sign * v_total, ROUND((v_sign * COALESCE(v_remaining, 0) + v_sign * v_amount) * 100) / 100);

  -- Back to what the row's own facts say, as delete_last_voucher and
  -- reverse_counterparty_setoff do: 'approved' only if someone attested it.
  v_new_status := CASE
    WHEN v_new_paid <> 0 THEN 'partially_paid'
    WHEN v_invoice.due_date IS NOT NULL
         AND v_invoice.due_date < public.stockholm_today()
         AND NOT COALESCE(v_invoice.is_credit_note, false) THEN 'overdue'
    WHEN v_invoice.approved_at IS NOT NULL THEN 'approved'
    ELSE 'registered'
  END;

  -- Fires unsettle_payment_order_on_supplier_payment_delete for a bank payment
  -- order this row had settled.
  DELETE FROM public.supplier_invoice_payments
  WHERE id = p_payment_id AND company_id = p_company_id;

  UPDATE public.supplier_invoices
  SET status = v_new_status,
      paid_at = NULL,
      paid_amount = v_new_paid,
      remaining_amount = v_new_remaining,
      updated_at = now()
  WHERE id = p_supplier_invoice_id AND company_id = p_company_id;

  -- The bank row the link's wrapper reconciled to this verifikat keeps that
  -- reconciliation (it is the verifikat's bank row whichever invoice it
  -- pays), but no longer says it paid this invoice. A bank row another of the
  -- invoice's payment rows was booked from keeps its tag.
  UPDATE public.transactions t
  SET supplier_invoice_id = NULL
  WHERE t.company_id = p_company_id
    AND t.supplier_invoice_id = p_supplier_invoice_id
    AND t.journal_entry_id = v_payment.journal_entry_id
    AND NOT EXISTS (
      SELECT 1 FROM public.supplier_invoice_payments o
      WHERE o.company_id = p_company_id
        AND o.supplier_invoice_id = p_supplier_invoice_id
        AND o.transaction_id = t.id
    );
  GET DIAGNOSTICS v_cleared_tags = ROW_COUNT;

  -- The link may have anchored the invoice's floating document on the
  -- verifikat (anchorSupplierInvoiceDocument). A document on a posted
  -- verifikat is never moved (BFL 5 kap 6 §), so it stays; the caller is told.
  IF v_invoice.document_id IS NOT NULL THEN
    v_document_on_voucher := EXISTS (
      SELECT 1 FROM public.document_attachments d
      WHERE d.id = v_invoice.document_id
        AND d.company_id = p_company_id
        AND d.journal_entry_id = v_payment.journal_entry_id
    );
  END IF;

  INSERT INTO public.audit_log
    (user_id, company_id, action, table_name, record_id, actor_id, old_state, new_state, description, actor_type, actor_label)
  VALUES (
    COALESCE(v_acting_user, v_payment.user_id),
    p_company_id,
    'DELETE',
    'supplier_invoice_payments',
    p_payment_id,
    v_acting_user,
    to_jsonb(v_payment),
    NULL,
    'Unlinked verifikat ' || COALESCE(v_voucher.voucher_series, '') || COALESCE(v_voucher.voucher_number::text, '')
      || ' from supplier invoice (unlink_supplier_invoice_from_voucher)',
    COALESCE(nullif(current_setting('gnubok.actor_type', true), ''), 'user'),
    nullif(current_setting('gnubok.actor_label', true), '')
  );

  RETURN jsonb_build_object(
    'ok', true,
    'payment_id', p_payment_id,
    'journal_entry_id', v_payment.journal_entry_id,
    'unlinked_amount', v_amount,
    'invoice_status', v_new_status,
    'paid_amount', v_new_paid,
    'remaining_amount', v_new_remaining,
    'cleared_transaction_tags', v_cleared_tags,
    'document_on_voucher', v_document_on_voucher
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.attach_supplier_invoice_settlement_voucher(p_supplier_invoice_id uuid, p_journal_entry_id uuid, p_user_id uuid, p_company_id uuid, p_notes text DEFAULT NULL::text, p_dry_run boolean DEFAULT false, p_link_basis text DEFAULT 'user_confirmed'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_invoice RECORD;
  v_voucher RECORD;
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_acting_user uuid := p_user_id;
  v_accounting_method text;
  v_settled numeric;
  v_explained numeric;
  v_unexplained numeric;
  v_matched numeric;
  v_used numeric;
  v_capacity numeric;
  v_payment_id uuid;
  -- An explicit NULL fails safe: nothing is written and the result says so.
  -- Left raw, `IF NOT NULL` would skip the INSERT and still answer ok, which
  -- reads as a write that never happened.
  v_dry_run boolean := COALESCE(p_dry_run, true);
BEGIN
  -- Attribution, as in link_supplier_invoice_to_voucher: for a user session the
  -- JWT sub is authoritative, so p_user_id cannot point the row at someone else.
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    v_acting_user := coalesce(
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid,
      p_user_id
    );
  END IF;

  IF p_notes IS NOT NULL AND char_length(p_notes) > 2000 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'ATTACH_SI_SETTLEMENT_NOTES_TOO_LONG',
      'details', jsonb_build_object('max_length', 2000, 'length', char_length(p_notes))
    );
  END IF;

  -- Serialise on the verifikat first, then on the invoice row. Two invoices
  -- attaching to one batch-payment verifikat at the same moment would otherwise
  -- both pass the capacity check below. The order is fixed (verifikat, then
  -- invoice) and link_supplier_invoice_to_voucher takes the invoice row lock
  -- only, so no two callers can wait on each other in a cycle.
  BEGIN
    PERFORM public.lock_cash_account_company(p_company_id);
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_INVOICE_NOT_FOUND');
  END;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('si-settlement-voucher:' || p_journal_entry_id::text, 0)
  );

  SELECT * INTO v_invoice
  FROM public.supplier_invoices
  WHERE id = p_supplier_invoice_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_INVOICE_NOT_FOUND');
  END IF;

  SELECT id, status, source_type, entry_date, reversed_by_id INTO v_voucher
  FROM public.journal_entries
  WHERE id = p_journal_entry_id AND company_id = p_company_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_VOUCHER_NOT_FOUND');
  END IF;

  -- Before every state check, so a batch that is run twice reports the pair as
  -- already attached instead of as an invoice with nothing left to explain.
  IF EXISTS (
    SELECT 1 FROM public.supplier_invoice_payments
    WHERE company_id = p_company_id
      AND supplier_invoice_id = p_supplier_invoice_id
      AND journal_entry_id = p_journal_entry_id
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_ALREADY_LINKED');
  END IF;

  -- Before the status check, so a credit note always gets this answer. The
  -- supplier_invoices_credit_note_not_payable constraint keeps a new credit
  -- note out of 'paid', but it is NOT VALID: a row that predates it can still
  -- stand as a paid credit note, and must not slip through as an invoice.
  IF COALESCE(v_invoice.is_credit_note, false) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_CREDIT_NOTE_UNSUPPORTED');
  END IF;

  -- An open invoice is link_supplier_invoice_to_voucher's business: that one
  -- records the payment. This one only explains a settlement that already stands.
  IF v_invoice.status NOT IN ('paid', 'partially_paid') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_NOT_SETTLED',
      'details', jsonb_build_object('status', v_invoice.status));
  END IF;

  IF COALESCE(v_invoice.currency, 'SEK') <> 'SEK' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_CURRENCY_UNSUPPORTED',
      'details', jsonb_build_object('invoice_currency', v_invoice.currency));
  END IF;

  IF v_voucher.status <> 'posted' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_NOT_POSTED',
      'details', jsonb_build_object('status', v_voucher.status));
  END IF;

  -- reverseEntry() flips a cancelled verifikat to status 'reversed', which the
  -- check above already refuses; reversed_by_id is read as well so a cancelled
  -- verifikat can never pass on the status alone.
  IF v_voucher.reversed_by_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_VOUCHER_NOT_ELIGIBLE',
      'details', jsonb_build_object('reason', 'reversed'));
  END IF;

  IF v_voucher.source_type IN ('opening_balance', 'storno') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_VOUCHER_NOT_ELIGIBLE',
      'details', jsonb_build_object('reason', 'source_type', 'source_type', v_voucher.source_type));
  END IF;

  -- A closed or locked period is NOT a reason to refuse: the row is reskontra,
  -- no verifikat is written or changed, and the payments this exists for sit in
  -- imported years that are closed by nature (link_supplier_invoice_to_voucher
  -- allows a locked period on the same ground). What must not happen is that a
  -- figure already ACTED ON shifts silently. A posted kontantmetoden cut-off for
  -- a year ending on E counted this invoice as a skuld when the invoice is
  -- dated on or before E and no payment on or before E was known. Evidence
  -- dated on or before E would make a recomputation disagree with that posted
  -- verifikat, with no rättelse to say why. So it is refused: the wrong cut-off
  -- is corrected first (storno the pair, which then reads as absent here exactly
  -- as it does in inspectKontantmetodCutoffPostings, and post it again).
  -- Evidence dated after E leaves that cut-off right and passes.
  IF EXISTS (
    SELECT 1
    FROM public.kontantmetod_cutoff_entries k
    JOIN public.journal_entries cje ON cje.id = k.journal_entry_id
    JOIN public.fiscal_periods fp ON fp.id = k.fiscal_period_id
    WHERE k.company_id = p_company_id
      AND k.kind = 'payable'
      AND cje.status = 'posted'
      AND fp.period_end >= v_voucher.entry_date
      AND fp.period_end >= v_invoice.invoice_date
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_CUTOFF_ALREADY_POSTED',
      'details', jsonb_build_object(
        'voucher_date', v_voucher.entry_date,
        'invoice_date', v_invoice.invoice_date
      ));
  END IF;

  -- What stands as settled. 'paid' means the whole total by definition of the
  -- status, and the total is also what the cut-off measures the rows against;
  -- 'partially_paid' is settled to the extent paid_amount says.
  v_settled := ROUND((CASE WHEN v_invoice.status = 'paid'
                           THEN COALESCE(v_invoice.total, 0)
                           ELSE COALESCE(v_invoice.paid_amount, 0) END) * 100) / 100;

  SELECT COALESCE(SUM(amount), 0) INTO v_explained
  FROM public.supplier_invoice_payments
  WHERE company_id = p_company_id
    AND supplier_invoice_id = p_supplier_invoice_id;
  v_explained := ROUND(v_explained * 100) / 100;

  v_unexplained := ROUND((v_settled - v_explained) * 100) / 100;
  IF v_unexplained <= 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_NOTHING_TO_EXPLAIN',
      'details', jsonb_build_object('settled', v_settled, 'explained', v_explained));
  END IF;

  -- The settlement side, by accounting method (defaults to accrual when there
  -- is no settings row, as in link_invoice_to_voucher).
  SELECT cs.accounting_method INTO v_accounting_method
  FROM public.company_settings cs
  WHERE cs.company_id = p_company_id;
  v_accounting_method := COALESCE(v_accounting_method, 'accrual');

  IF v_accounting_method = 'cash' THEN
    -- Kontantmetoden: the paying verifikat credits a liquid-funds account (19xx).
    SELECT COALESCE(SUM(credit_amount), 0) INTO v_matched
    FROM public.journal_entry_lines
    WHERE journal_entry_id = p_journal_entry_id
      AND account_number LIKE '19%'
      AND credit_amount > 0;
  ELSE
    -- Faktureringsmetoden: the paying verifikat debits leverantörsskulder (244x).
    SELECT COALESCE(SUM(debit_amount), 0) INTO v_matched
    FROM public.journal_entry_lines
    WHERE journal_entry_id = p_journal_entry_id
      AND account_number LIKE '244%'
      AND debit_amount > 0;
  END IF;
  v_matched := ROUND(v_matched * 100) / 100;

  IF v_matched <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_NO_SETTLEMENT_SIDE',
      'details', jsonb_build_object(
        'accounting_method', v_accounting_method,
        'expected', CASE WHEN v_accounting_method = 'cash' THEN '19xx credit' ELSE '244x debit' END
      ));
  END IF;

  -- A row in another currency on the same verifikat has used an amount of the
  -- kronor side that cannot be read off the row, so the capacity is unknown.
  IF EXISTS (
    SELECT 1 FROM public.supplier_invoice_payments
    WHERE company_id = p_company_id
      AND journal_entry_id = p_journal_entry_id
      AND COALESCE(currency, 'SEK') <> 'SEK'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_VOUCHER_CURRENCY_UNSUPPORTED');
  END IF;

  -- Every row already pointing at this verifikat, whichever invoice and
  -- whichever path wrote it, has used part of its settlement side. A row
  -- below zero belongs to a credit settled on the 244x credit, the other side
  -- of the verifikat, and uses none of this one (20261210002000).
  SELECT COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0) INTO v_used
  FROM public.supplier_invoice_payments
  WHERE company_id = p_company_id
    AND journal_entry_id = p_journal_entry_id;
  v_used := ROUND(v_used * 100) / 100;

  v_capacity := ROUND((v_matched - v_used) * 100) / 100;
  IF v_unexplained > v_capacity + 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ATTACH_SI_SETTLEMENT_EXCEEDS_VOUCHER',
      'details', jsonb_build_object(
        'unexplained', v_unexplained,
        'voucher_settlement_side', v_matched,
        'already_attached', v_used,
        'capacity', v_capacity
      ));
  END IF;

  IF NOT v_dry_run THEN
    -- The fixed prefix marks every row this function wrote, so one run can be
    -- found and undone with a single DELETE (same idea as backfill:#2019).
    INSERT INTO public.supplier_invoice_payments (
      user_id, company_id, supplier_invoice_id, payment_date, amount, currency,
      journal_entry_id, transaction_id, notes, link_basis, link_evidence
    ) VALUES (
      v_acting_user, p_company_id, p_supplier_invoice_id, v_voucher.entry_date,
      v_unexplained, 'SEK', p_journal_entry_id, NULL,
      'settlement-evidence' || CASE WHEN p_notes IS NULL THEN '' ELSE ': ' || p_notes END,
      public.resolve_link_basis(p_link_basis), NULL
    )
    RETURNING id INTO v_payment_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'dry_run', v_dry_run,
    'payment_id', v_payment_id,
    'supplier_invoice_id', p_supplier_invoice_id,
    'journal_entry_id', p_journal_entry_id,
    'payment_date', v_voucher.entry_date,
    'amount', v_unexplained,
    'settled', v_settled,
    'explained_before', v_explained,
    'voucher_settlement_side', v_matched,
    'voucher_capacity_after', ROUND((v_capacity - v_unexplained) * 100) / 100
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_last_voucher(p_company_id uuid, p_entry_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_entry            record;
  v_period           record;
  v_max_voucher      integer;
  v_ref_count        integer;
  v_caller_role      text;
  v_snapshot         jsonb;
  v_lines_snapshot   jsonb;
  v_is_period_ib     boolean := false;
  v_claim_ids        uuid[];
  v_removed_payments jsonb := '[]'::jsonb;
  v_touched_invoices uuid[];
  v_register_effects jsonb := '{}'::jsonb;
  v_original_source_type text;
  v_original_source_id   uuid;
  v_row_id               uuid;
  v_row_entry_id         uuid;
  v_row_ignored          boolean;
  v_row_elsewhere        boolean := false;
  v_returned_tax_row_ids uuid[];
  v_tax_row_id           uuid;
  v_relinked_invoice_id  uuid;
  v_root_source_type     text;
  v_root_source_id       uuid;
  v_corrected_status     text;
  v_released_invoice_ids uuid[];
BEGIN
  SELECT cm.role INTO v_caller_role
  FROM company_members cm
  WHERE cm.company_id = p_company_id
    AND cm.user_id = auth.uid();

  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Only company owners and admins can delete vouchers';
  END IF;

  SELECT * INTO v_entry
  FROM journal_entries
  WHERE id = p_entry_id
    AND company_id = p_company_id
  FOR UPDATE;

  IF v_entry IS NULL THEN
    RAISE EXCEPTION 'Journal entry not found';
  END IF;

  IF v_entry.status NOT IN ('posted', 'draft') THEN
    RAISE EXCEPTION 'Only posted or draft entries can be deleted (current status: %)', v_entry.status;
  END IF;

  SELECT jsonb_agg(to_jsonb(l)) INTO v_lines_snapshot
  FROM journal_entry_lines l
  WHERE l.journal_entry_id = p_entry_id;

  v_snapshot := to_jsonb(v_entry) || jsonb_build_object('lines', COALESCE(v_lines_snapshot, '[]'::jsonb));

  IF v_entry.status = 'draft' THEN
    PERFORM set_config('gnubok.allow_delete', 'true', true);

    UPDATE document_attachments
    SET journal_entry_id = NULL
    WHERE journal_entry_id = p_entry_id;

    DELETE FROM journal_entries WHERE id = p_entry_id;

    INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, description)
    VALUES (
      v_entry.user_id,
      p_company_id,
      'DELETE',
      'journal_entries',
      p_entry_id,
      auth.uid(),
      v_snapshot,
      'Deleted draft journal entry (delete_last_voucher RPC, caller: ' || auth.uid() || ')'
    );

    RETURN jsonb_build_object(
      'deleted', true,
      'voucher_series', v_entry.voucher_series,
      'voucher_number', v_entry.voucher_number,
      'was_draft', true
    );
  END IF;

  SELECT * INTO v_period
  FROM fiscal_periods
  WHERE id = v_entry.fiscal_period_id
  FOR UPDATE;

  IF v_period.is_closed THEN
    RAISE EXCEPTION 'Cannot delete voucher in a closed fiscal period';
  END IF;

  IF v_period.locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot delete voucher in a locked fiscal period';
  END IF;

  PERFORM 1 FROM voucher_sequences
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series
  FOR UPDATE;

  SELECT MAX(voucher_number) INTO v_max_voucher
  FROM journal_entries
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series
    AND status NOT IN ('cancelled', 'draft');

  IF v_entry.voucher_number != v_max_voucher THEN
    RAISE EXCEPTION 'Kan bara radera det sista verifikatet i serien. % har nummer % men senaste är %',
      v_entry.voucher_series, v_entry.voucher_number, v_max_voucher;
  END IF;

  SELECT COUNT(*) INTO v_ref_count
  FROM journal_entries
  WHERE company_id = p_company_id
    AND status != 'cancelled'
    AND (reverses_id = p_entry_id OR correction_of_id = p_entry_id);

  IF v_ref_count > 0 THEN
    RAISE EXCEPTION 'Cannot delete: other entries reference this voucher (% references)',
      v_ref_count;
  END IF;

  -- A correction carries the pointer of the utlagg correctEntry moved off the
  -- original. Returned here, ahead of the register checks: they read a claim
  -- that names this verifikat as its own, refused when paid out and removed
  -- with the verifikat, and this claim's verifikat is the original again. A
  -- refusal further down rolls this back with everything else.
  IF v_entry.correction_of_id IS NOT NULL THEN
    UPDATE expense_claims
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;
  END IF;

  -- ===== Registers that hang on this verifikat (see the file header) =====
  -- Refusals first, mutations after: nothing below may change a row before
  -- every reason to refuse the whole delete has been checked.

  -- Utlagg, by the forward FK and by the entry's own source link (covers a
  -- failed back-link write). Locked: create_expense_payout_batch and
  -- settle_expense_claims_via_salary_run lock the same rows, so payout state
  -- cannot appear between this check and the delete.
  SELECT array_agg(c.id) INTO v_claim_ids
  FROM (
    SELECT ec.id
    FROM expense_claims ec
    WHERE ec.company_id = p_company_id
      AND (
        ec.journal_entry_id = p_entry_id
        OR (v_entry.source_type = 'expense_claim' AND ec.id = v_entry.source_id)
      )
    FOR UPDATE
  ) c;

  IF v_claim_ids IS NOT NULL THEN
    -- Money that has moved outranks the delete. Refuse here, while the
    -- verifikat still exists, instead of leaving a paid claim without one.
    IF EXISTS (
      SELECT 1 FROM expense_claims ec
      WHERE ec.id = ANY (v_claim_ids)
        AND (ec.status = 'paid' OR ec.payout_batch_id IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: utlägget är redan utbetalt eller ligger i en utbetalning. Ångra utbetalningen först.';
    END IF;

    -- Any payslip line, draft included: deleting a verifikat is not a request
    -- to change a salary run. The register's own delete handles a draft line.
    IF EXISTS (
      SELECT 1 FROM salary_line_items sli
      WHERE sli.source_expense_claim_id = ANY (v_claim_ids)
    ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: utlägget ligger på ett lönebesked. Ta bort raden från lönebeskedet först.';
    END IF;
  END IF;

  -- Supplier payment rows on this entry, by FK. Removed by id and kept whole
  -- in the snapshot: the table has no audit trigger of its own.
  WITH removed AS (
    DELETE FROM supplier_invoice_payments sip
    WHERE sip.company_id = p_company_id
      AND sip.journal_entry_id = p_entry_id
    RETURNING sip.*
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_removed_payments
  FROM removed r;

  -- Revert each invoice by exactly its removed share. An invoice whose
  -- payment verifikat this is but that has no payment row (cash payment:
  -- always a full payment) is reverted in full, as the TS sync does.
  WITH share AS (
    SELECT (p ->> 'supplier_invoice_id')::uuid AS invoice_id,
           SUM((p ->> 'amount')::numeric)      AS amount
    FROM jsonb_array_elements(v_removed_payments) p
    GROUP BY 1
  ),
  target AS (
    SELECT si.id,
           -- A row of an invoice below zero is negative (20261210002000):
           -- its revert stays on that side of zero, as every other does.
           CASE WHEN COALESCE(s.amount, si.paid_amount) < 0
                THEN LEAST(ROUND(si.paid_amount - COALESCE(s.amount, si.paid_amount), 2), 0)
                ELSE GREATEST(ROUND(si.paid_amount - COALESCE(s.amount, si.paid_amount), 2), 0)
           END AS new_paid
    FROM supplier_invoices si
    LEFT JOIN share s ON s.invoice_id = si.id
    WHERE si.company_id = p_company_id
      AND (s.invoice_id IS NOT NULL OR si.payment_journal_entry_id = p_entry_id)
    FOR UPDATE OF si
  ),
  reverted AS (
    UPDATE supplier_invoices si
    SET paid_amount      = t.new_paid,
        remaining_amount = ROUND(si.total - t.new_paid, 2),
        -- Back to what the row's own facts say. 'approved' only if someone
        -- attested it: a privately paid invoice is inserted as 'paid' and was
        -- never approved, so claiming 'approved' would invent an attest.
        status = CASE
          WHEN t.new_paid <> 0 THEN 'partially_paid'
          WHEN si.due_date IS NOT NULL AND si.due_date < CURRENT_DATE THEN 'overdue'
          WHEN si.approved_at IS NOT NULL THEN 'approved'
          ELSE 'registered'
        END,
        paid_at = CASE WHEN t.new_paid <> 0 THEN si.paid_at ELSE NULL END,
        payment_journal_entry_id = CASE
          WHEN si.payment_journal_entry_id = p_entry_id THEN NULL
          ELSE si.payment_journal_entry_id
        END,
        -- "Paid with private funds" describes a payment. With nothing paid
        -- it is no longer true, and the row is an ordinary unpaid invoice.
        paid_with_private_funds = CASE WHEN t.new_paid <> 0 THEN si.paid_with_private_funds ELSE false END
    FROM target t
    WHERE si.id = t.id
    RETURNING si.id
  )
  SELECT array_agg(id) INTO v_touched_invoices FROM reverted;

  -- Release the bank lines: the pointer FK clears itself on delete, but
  -- supplier_invoice_id / category / is_business do not, and they keep the
  -- line out of the inbox. Only lines tied to this entry or its payment rows.
  UPDATE transactions t
  SET journal_entry_id    = NULL,
      supplier_invoice_id = NULL,
      is_business         = NULL,
      category            = NULL
  WHERE t.company_id = p_company_id
    AND v_touched_invoices IS NOT NULL
    AND t.supplier_invoice_id = ANY (v_touched_invoices)
    AND (
      t.journal_entry_id = p_entry_id
      OR t.id IN (
        SELECT (p ->> 'transaction_id')::uuid
        FROM jsonb_array_elements(v_removed_payments) p
        WHERE p ->> 'transaction_id' IS NOT NULL
      )
    );

  -- Eligibility was settled above, under lock. salary_line_items is
  -- ON DELETE RESTRICT, so a line that appeared anyway still refuses here.
  IF v_claim_ids IS NOT NULL THEN
    DELETE FROM expense_claims ec
    WHERE ec.company_id = p_company_id
      AND ec.id = ANY (v_claim_ids);
  END IF;

  v_register_effects := jsonb_build_object(
    'removed_expense_claim_ids',       COALESCE(to_jsonb(v_claim_ids), '[]'::jsonb),
    'removed_supplier_payments',       v_removed_payments,
    'reverted_supplier_invoice_ids',   COALESCE(to_jsonb(v_touched_invoices), '[]'::jsonb)
  );
  v_snapshot := v_snapshot || jsonb_build_object('register_effects', v_register_effects);

  -- The original the rättelse chain starts from: the verifikat this storno
  -- reverses or this correction corrects, followed over correction_of_id to
  -- the one that corrects nothing, at most 10 hops counted from the
  -- verifikat the storno reverses or from this correction, as
  -- correctedOriginalOf (lib/core/bookkeeping/correction-chain.ts) walks it
  -- for the reversal hooks. A verifikat that is not a correction is its own
  -- root. A chain that does not end within the hops gives no root.
  IF COALESCE(v_entry.correction_of_id, v_entry.reverses_id) IS NOT NULL THEN
    WITH RECURSIVE chain AS (
      SELECT e.id, e.correction_of_id, e.source_type, e.source_id,
             CASE WHEN v_entry.correction_of_id IS NOT NULL THEN 1 ELSE 0 END AS hops
      FROM journal_entries e
      WHERE e.id = COALESCE(v_entry.correction_of_id, v_entry.reverses_id)
        AND e.company_id = p_company_id
      UNION ALL
      SELECT p.id, p.correction_of_id, p.source_type, p.source_id, c.hops + 1
      FROM chain c
      JOIN journal_entries p
        ON p.id = c.correction_of_id
       AND p.company_id = p_company_id
      WHERE c.hops < 10
    )
    SELECT c.source_type, c.source_id
    INTO v_root_source_type, v_root_source_id
    FROM chain c
    WHERE c.correction_of_id IS NULL
    LIMIT 1;
  END IF;

  IF v_entry.reverses_id IS NOT NULL THEN
    -- Deleting a storno brings its original back as posted. When the original
    -- booked a bank row, that row was released when it was un-booked (pointer,
    -- is_business and category cleared). Without the row the original is a
    -- posted verifikat its bank row does not know about: the row waits in
    -- Att bokfora and a second booking books the money twice.
    SELECT o.source_type, o.source_id
    INTO v_original_source_type, v_original_source_id
    FROM journal_entries o
    WHERE o.id = v_entry.reverses_id
      AND o.company_id = p_company_id;

    IF v_original_source_type = 'bank_transaction' AND v_original_source_id IS NOT NULL THEN
      SELECT t.id, t.journal_entry_id, t.is_ignored
      INTO v_row_id, v_row_entry_id, v_row_ignored
      FROM transactions t
      WHERE t.id = v_original_source_id
        AND t.company_id = p_company_id
      FOR UPDATE;

      IF v_row_id IS NOT NULL THEN
        v_row_elsewhere :=
          (v_row_entry_id IS NOT NULL AND v_row_entry_id <> v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM transaction_voucher_links l
                     WHERE l.transaction_id = v_row_id AND l.journal_entry_id <> v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM invoice_payments ip
                     WHERE ip.transaction_id = v_row_id AND ip.journal_entry_id IS DISTINCT FROM v_entry.reverses_id)
          OR EXISTS (SELECT 1 FROM supplier_invoice_payments sp
                     WHERE sp.transaction_id = v_row_id AND sp.journal_entry_id IS DISTINCT FROM v_entry.reverses_id);

        -- The row was booked again after the storno: bringing the original
        -- back would book the same money twice. Refused before anything moves.
        IF v_row_elsewhere THEN
          RAISE EXCEPTION 'Verifikatet kan inte raderas: bankraden som det makulerade verifikatet bokade är bokförd igen. Radera eller makulera den nya bokningen först.';
        END IF;
      END IF;
    END IF;

    -- The same for a supplier invoice: the original is its registration, or
    -- a correction of it, and the invoice was booked on another verifikat
    -- that stands since the storno (Bokför after the storno cleared the
    -- pointer). Bringing the original back would book the purchase twice.
    -- Refused before anything moves.
    IF v_original_source_type IN ('supplier_invoice_registered', 'correction')
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM supplier_invoices si
         JOIN journal_entries b
           ON b.id = si.registration_journal_entry_id
          AND b.company_id = p_company_id
          AND b.status = 'posted'
         WHERE si.id = v_root_source_id
           AND si.company_id = p_company_id
           AND si.registration_journal_entry_id <> v_entry.reverses_id
       ) THEN
      RAISE EXCEPTION 'Verifikatet kan inte raderas: leverantörsfakturan som det makulerade verifikatet bokade är bokförd igen. Radera eller makulera den nya bokningen först.';
    END IF;

    PERFORM set_config('gnubok.allow_delete', 'true', true);
    UPDATE journal_entries
    SET status = 'posted', reversed_by_id = NULL
    WHERE id = v_entry.reverses_id
      AND company_id = p_company_id;

    -- The row follows its verifikat back, in the state the booking flows
    -- leave it in ('uncategorized' is the column default; the verifikat is the
    -- booking truth). A row the user ignored stays as the user left it.
    IF v_row_id IS NOT NULL AND v_row_entry_id IS NULL AND NOT COALESCE(v_row_ignored, false) THEN
      UPDATE transactions
      SET journal_entry_id = v_entry.reverses_id,
          is_business      = true,
          category         = 'uncategorized'
      WHERE id = v_row_id
        AND company_id = p_company_id
        AND journal_entry_id IS NULL;

      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,reanchored_transaction_id}', to_jsonb(v_row_id), true
      );
    END IF;

    -- A tax account booking ('tax_account', or 'system' from before that
    -- type) names its skattekonto row in source_id, and reverseEntry cleared
    -- the row's pointer. The row names the original again, and its proposal
    -- goes with the link as Koppla writes it. A row linked elsewhere or
    -- ignored since stays as it is. A 'system' verifikat that is not a tax
    -- account booking (a disposal, a component replacement) names no tax row
    -- and matches nothing.
    IF v_original_source_type IN ('tax_account', 'system') AND v_original_source_id IS NOT NULL THEN
      UPDATE skattekonto_transactions
      SET journal_entry_id           = v_entry.reverses_id,
          suggested_journal_entry_id = NULL,
          suggested_at               = NULL
      WHERE id = v_original_source_id
        AND company_id = p_company_id
        AND journal_entry_id IS NULL
        AND is_ignored = false
      RETURNING id INTO v_tax_row_id;

      IF v_tax_row_id IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,reanchored_tax_account_row_id}', to_jsonb(v_tax_row_id), true
        );
      END IF;
    END IF;

    -- A supplier invoice's registration names the invoice in source_id, and
    -- the storno cleared the invoice's pointer to it. The invoice names the
    -- original again, the pointer alone as Bokför's hand-back writes it. An
    -- invoice that names another verifikat (one that stands refused the
    -- delete above), or retired ('reversed': the undo of a failed
    -- registration), stays as it is. The original is the
    -- registration itself or a correction of it: the reversal hook follows a
    -- correction to its registration and clears the pointer the same way, so
    -- the invoice is the one the chain's root names.
    IF v_original_source_type IN ('supplier_invoice_registered', 'correction')
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL THEN
      UPDATE supplier_invoices
      SET registration_journal_entry_id = v_entry.reverses_id
      WHERE id = v_root_source_id
        AND company_id = p_company_id
        AND registration_journal_entry_id IS NULL
        AND status <> 'reversed'
        AND reversed_at IS NULL
      RETURNING id INTO v_relinked_invoice_id;

      IF v_relinked_invoice_id IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,reanchored_supplier_invoice_id}', to_jsonb(v_relinked_invoice_id), true
        );
      END IF;
    END IF;
  END IF;

  -- #2364: a correction carries the bank anchors correctEntry moved off the
  -- original. Return them before the FKs drop them with the row (pointer:
  -- ON DELETE SET NULL, junction: ON DELETE CASCADE), so the original, once
  -- its storno is deleted too, still explains its bank rows.
  --
  -- It carries the pointers of the records it books the same way: the invoice
  -- (invoices.journal_entry_id, supplier_invoices.registration_journal_entry_id)
  -- and the inbox item it was booked from
  -- (invoice_inbox_items.created_journal_entry_id), all ON DELETE SET NULL.
  -- Returned to the original too, so each names the verifikat that books it
  -- once the storno is deleted as well. The utlagg went back above.
  IF v_entry.correction_of_id IS NOT NULL THEN
    UPDATE transactions
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    DELETE FROM transaction_voucher_links l
    WHERE l.company_id = p_company_id
      AND l.journal_entry_id = p_entry_id
      AND EXISTS (
        SELECT 1 FROM transaction_voucher_links x
        WHERE x.transaction_id = l.transaction_id
          AND x.journal_entry_id = v_entry.correction_of_id
      );

    UPDATE transaction_voucher_links
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    UPDATE invoices
    SET journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND journal_entry_id = p_entry_id;

    -- A correction of a registration whose storno still stands: the
    -- registration stays reversed after this delete, and a supplier invoice
    -- never names a reversed registration (the reversal hook clears the
    -- pointer after a storno of it or of its correction). The invoice the
    -- registration was booked from (the chain root's source_id) names
    -- nothing instead, so it reads not booked and Bokför books it, and
    -- deleting the storno later hands it back (the storno branch above, by
    -- that same source_id). Any other invoice that names the correction is
    -- handed back to the verifikat it corrects, as before.
    SELECT o.status INTO v_corrected_status
    FROM journal_entries o
    WHERE o.id = v_entry.correction_of_id
      AND o.company_id = p_company_id;

    IF v_corrected_status IS DISTINCT FROM 'posted'
       AND v_root_source_type = 'supplier_invoice_registered'
       AND v_root_source_id IS NOT NULL THEN
      WITH released AS (
        UPDATE supplier_invoices
        SET registration_journal_entry_id = NULL
        WHERE id = v_root_source_id
          AND company_id = p_company_id
          AND registration_journal_entry_id = p_entry_id
        RETURNING id
      )
      SELECT array_agg(id) INTO v_released_invoice_ids FROM released;

      IF v_released_invoice_ids IS NOT NULL THEN
        v_snapshot := jsonb_set(
          v_snapshot, '{register_effects,released_supplier_invoice_ids}', to_jsonb(v_released_invoice_ids), true
        );
      END IF;
    END IF;

    UPDATE supplier_invoices
    SET registration_journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND registration_journal_entry_id = p_entry_id;

    UPDATE invoice_inbox_items
    SET created_journal_entry_id = v_entry.correction_of_id
    WHERE company_id = p_company_id
      AND created_journal_entry_id = p_entry_id;

    -- The tax account rows the correction took over from the original
    -- (lib/skatteverket/handlers/tax-row-follows-correction.ts) go back the
    -- same way, the pointer alone as that move wrote it.
    WITH returned AS (
      UPDATE skattekonto_transactions
      SET journal_entry_id = v_entry.correction_of_id
      WHERE company_id = p_company_id
        AND journal_entry_id = p_entry_id
      RETURNING id
    )
    SELECT array_agg(id) INTO v_returned_tax_row_ids FROM returned;

    IF v_returned_tax_row_ids IS NOT NULL THEN
      v_snapshot := jsonb_set(
        v_snapshot, '{register_effects,returned_tax_account_row_ids}', to_jsonb(v_returned_tax_row_ids), true
      );
    END IF;
  END IF;

  v_is_period_ib := (v_period.opening_balance_entry_id = p_entry_id);
  IF v_is_period_ib THEN
    UPDATE fiscal_periods
    SET opening_balances_set = false
    WHERE id = v_entry.fiscal_period_id;

    UPDATE fiscal_periods
    SET opening_balance_entry_id = NULL
    WHERE id = v_entry.fiscal_period_id;
  END IF;

  UPDATE sie_imports
  SET opening_balance_entry_id = NULL
  WHERE opening_balance_entry_id = p_entry_id;

  PERFORM set_config('gnubok.allow_delete', 'true', true);

  UPDATE document_attachments
  SET journal_entry_id = NULL
  WHERE journal_entry_id = p_entry_id;

  DELETE FROM journal_entries WHERE id = p_entry_id;

  UPDATE voucher_sequences
  SET last_number = GREATEST(last_number - 1, 0)
  WHERE company_id = p_company_id
    AND fiscal_period_id = v_entry.fiscal_period_id
    AND voucher_series = v_entry.voucher_series;

  INSERT INTO audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, description)
  VALUES (
    v_entry.user_id,
    p_company_id,
    'DELETE',
    'journal_entries',
    p_entry_id,
    auth.uid(),
    v_snapshot,
    'Deleted voucher ' || v_entry.voucher_series || v_entry.voucher_number ||
    CASE WHEN v_is_period_ib THEN ' (was period IB)' ELSE '' END ||
    ' (delete_last_voucher RPC, caller: ' || auth.uid() || ')'
  );

  RETURN jsonb_build_object(
    'deleted', true,
    'voucher_series', v_entry.voucher_series,
    'voucher_number', v_entry.voucher_number,
    'was_period_ib', v_is_period_ib
  );
END;
$function$;
