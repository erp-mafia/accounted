SELECT set_config('lock_timeout', '5s', true);

-- A credit settles once.
-- pg-test: tests/pg/credit-settles-once.pg.test.ts
--
-- THE GAP: a credit is counted on two documents, and each door read one.
--   Customer: a kreditfaktura's verifikat credits 1510. A refund records
--     what it paid back on the credit note (paid_amount, and a payment row
--     that names the refund's own verifikat). link_invoice_to_voucher counted
--     only payment rows that name the credit note's verifikat, so a credit
--     already refunded could also pay another invoice of the customer. The
--     other order was refused, but not when the two ran at the same time.
--   Supplier: a credit kept as an invoice of its own (total below zero) is
--     registered Dr 2440. That verifikat could be linked as the payment of
--     another invoice while the credit stayed open, and then be set off or
--     paid back a second time.
--
-- THE RULE NOW:
--   link_invoice_to_voucher: on a kreditfaktura's own verifikat, what the
--     credit note has paid back counts as used, read under a lock on the
--     credit note. Nothing left: LINK_VOUCHER_FULLY_ALLOCATED, as before.
--   credit_note_refund_within_credit (trigger on invoices): a refund that,
--     with the payment rows on the credit note's verifikat, takes more than
--     the credit is refused. It waits for a link that holds the lock and
--     then sees its row. A difference below one krona is the öre a verifikat
--     rounded and passes.
--   link_supplier_invoice_to_voucher: the registration verifikat of such a
--     credit is refused as a payment, LINK_SI_VOUCHER_OPEN_CREDIT: the
--     set-off settles both invoices. A flagged credit note
--     (is_credit_note) has no balance of its own and links as before.
--
-- The two functions are the installed definitions (20261207160000 and
-- 20261210002000) with only these edits; signatures, grants, locks, codes and
-- every other guard are unchanged. The TypeScript twins are
-- lib/invoices/voucher-matching.ts and supplier-voucher-matching.ts. No
-- existing row changes, and no enforcement trigger is touched.
--
-- lock_timeout: CREATE TRIGGER takes a short table lock on invoices. If a long
-- transaction holds it, the migration fails after 5 s and is run again.

CREATE OR REPLACE FUNCTION public.link_invoice_to_voucher(p_invoice_id uuid, p_journal_entry_id uuid, p_user_id uuid, p_company_id uuid, p_notes text DEFAULT NULL::text, p_amount numeric DEFAULT NULL::numeric, p_actor_type text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text, p_event_ids uuid[] DEFAULT NULL::uuid[], p_event_mode text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_invoice RECORD;
  v_voucher RECORD;
  v_ar_credit_total numeric := 0;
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
  -- Which side settles this invoice: invoice_settlement_side() (#3440).
  v_settlement_side text;
  v_entry_side text;
  -- The claim on a card acquirer the bank_debit side settles on: 1686, 1580
  -- and the company's own store accounts (card_acquirer_receivable_accounts,
  -- 20261207160000).
  v_card_claims text[];
  -- Unit resolution (20260726140000): the currency the invoice's amounts are
  -- quoted in, plus the matched-side lines that cannot be expressed in it.
  v_invoice_currency text;
  v_account_prefix text;
  v_unreadable_count integer := 0;
  v_unreadable_currency text;
  -- FX residual settlement (new): a foreign invoice whose matched side is
  -- booked plain SEK. See the header comment.
  v_readable_count integer := 0;
  v_sek_side_total numeric := 0;
  v_foreign_label_count integer := 0;
  v_booked_sek numeric;
  v_fx_diff numeric := 0;
  v_fx_settled boolean := false;
  v_payment_rate numeric;     -- round-6 effective rate (traceability)
  v_fx_account text;
  v_fx_entry_id uuid;
  v_fx_voucher_number int;
  v_fiscal_period_id uuid;
  v_period_is_closed boolean;
  v_period_locked_at timestamptz;
  v_inv_number_short text;
  v_doc_dims jsonb;  -- the invoice's bag (coerce_dimensions_bag), on both residual legs
  -- The SEK-booked fallback read the voucher (as the whole remainder).
  v_fx_fallback boolean := false;
  -- Capacity of the voucher's settlement side, on both sides: what payment
  -- rows for other invoices have already used of it (crm#1434).
  v_used numeric := 0;
  v_used_other_currency integer := 0;
  v_used_rows integer := 0;
  v_side_total numeric;  -- the settlement side before v_used is taken off
  v_side_key text;       -- 'ar_credit' or 'bank_debit', for the details
  -- The caller's stated share of the voucher (p_amount, öre-rounded), or NULL.
  v_amount numeric;
  -- The öresavrundning the invoice's own verifikat booked (20261126170500).
  v_carried jsonb;                     -- document_carried_sek for the invoice
  v_booked_ore numeric := 0;           -- the remainder less what 151x carries (bookedOreRounding)
  v_receivable numeric;                -- what 151x carries for the invoice
  v_clears_carried boolean := false;   -- the link settles the invoice in full on what 151x carries
  v_cleared numeric;                   -- what the link takes of what the voucher has left
  -- A remainder under one krona the voucher itself wrote off (20261130035000).
  -- The kreditfaktura whose own verifikat this is, and what it has paid back
  -- to the customer (20261227193710).
  v_credit RECORD;
  v_refunded numeric := 0;
  v_written_off numeric := 0;          -- the gap the voucher's own non-settlement debit books
  v_clears_written_off boolean := false;  -- the link settles the invoice in full on that write-off
BEGIN
  -- 0. Tenant guard (mirrors 20260611140000): anon/authenticated may only act
  --    on their own companies; service_role / direct access bypasses. The
  --    NULL-safe caller_is_company_member() form (20260703180000): the raw
  --    membership-subquery shape skips the deny branch on UNKNOWN and is
  --    banned by the pg-real ratchet (tests/pg/null-safe-tenant-guards
  --    .pg.test.ts, which scans prosrc, comments included).
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF NOT public.caller_is_company_member(p_company_id) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_INVOICE_NOT_FOUND');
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
      'code', 'LINK_VOUCHER_NOTES_TOO_LONG',
      'details', jsonb_build_object('max_length', 2000, 'length', char_length(p_notes))
    );
  END IF;

  -- A stated share is an amount of money in the invoice's currency: positive
  -- to the öre. Refused before any lock is taken, like the note above.
  IF p_amount IS NOT NULL THEN
    v_amount := ROUND(p_amount * 100) / 100;
    IF v_amount <= 0 OR v_amount = 'NaN'::numeric THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_AMOUNT_INVALID',
        'details', jsonb_build_object('amount', p_amount));
    END IF;
  END IF;

  -- 1. Lock the invoice for the duration of this transaction. FOR UPDATE so a
  --    concurrent linker has to wait until we commit (or roll back).
  PERFORM public.lock_cash_account_company(p_company_id);

  SELECT * INTO v_invoice
  FROM public.invoices
  WHERE id = p_invoice_id AND company_id = p_company_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_INVOICE_NOT_FOUND');
  END IF;

  IF v_invoice.status NOT IN ('sent', 'overdue', 'partially_paid') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'LINK_VOUCHER_INVOICE_FULLY_PAID',
      'details', jsonb_build_object('status', v_invoice.status)
    );
  END IF;

  v_remaining := COALESCE(v_invoice.remaining_amount,
                          v_invoice.total - COALESCE(v_invoice.paid_amount, 0));
  IF v_remaining <= 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_INVOICE_FULLY_PAID');
  END IF;

  -- 2. Resolve the voucher.
  SELECT * INTO v_voucher
  FROM public.journal_entries
  WHERE id = p_journal_entry_id AND company_id = p_company_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_VOUCHER_NOT_FOUND');
  END IF;

  IF v_voucher.status <> 'posted' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'LINK_VOUCHER_NOT_POSTED',
      'details', jsonb_build_object('status', v_voucher.status)
    );
  END IF;

  IF v_voucher.source_type IN ('opening_balance', 'storno') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'LINK_VOUCHER_NO_AR_CREDIT',
      'details', jsonb_build_object('source_type', v_voucher.source_type)
    );
  END IF;

  -- 3. Sum the matched amount across the voucher's lines, EXPRESSED IN THE
  --    INVOICE'S CURRENCY, on the side invoice_settlement_side() names: the
  --    19xx debit for a kontantmetod invoice that was never booked, the 151x
  --    credit for every other invoice (faktureringsmetoden, and a kontantmetod
  --    invoice carried at the year end or otherwise booked). The invoice row
  --    is locked and visible here, so the helper always answers; the
  --    COALESCE keeps the receivable side as the safe default regardless.
  SELECT s.settlement_side, s.account_prefix, s.entry_side
    INTO v_settlement_side, v_account_prefix, v_entry_side
  FROM public.invoice_settlement_side(p_invoice_id, p_company_id) s;
  v_settlement_side := COALESCE(v_settlement_side, 'ar_credit');
  v_account_prefix := COALESCE(v_account_prefix, '151');
  v_entry_side := COALESCE(v_entry_side, 'credit');
  -- The company's claim on a card acquirer (20261207160000): 1686, 1580 and
  -- every account its webshop stores book a payment method to that is such
  -- a claim. Read once; every settlement and sale check below takes it.
  v_card_claims := public.card_acquirer_receivable_accounts(p_company_id);

  -- `invoices.currency` is `text default 'SEK'` and therefore NULLABLE; a
  -- missing code has always meant kronor, and must not be read as "not SEK".
  v_invoice_currency := COALESCE(v_invoice.currency, 'SEK');

  IF v_invoice_currency = 'SEK' THEN
    -- From 20260620130000, branching on the settlement side instead of the
    -- company's method. The ledger columns are kronor already, so the
    -- document label on the line is irrelevant here.
    IF v_settlement_side = 'bank_debit' THEN
      -- Kontantmetoden, unbooked invoice: the payment verifikat debits
      -- where the money landed, a liquid-funds account (19xx), the owner's
      -- private funds (2013) or the claim on a card acquirer (v_card_claims):
      -- invoice_settlement_line() (20261031225028, 20261207160000).
      SELECT COALESCE(SUM(debit_amount), 0), MAX(currency)
        INTO v_ar_credit_total, v_line_currency
      FROM public.journal_entry_lines
      WHERE journal_entry_id = p_journal_entry_id
        AND public.invoice_settlement_line('bank_debit', account_number, v_card_claims)
        AND debit_amount > 0;
    ELSE
      -- The invoice is booked (faktureringsmetoden, or a kontantmetod carry):
      -- the payment verifikat credits the AR account (151x).
      SELECT COALESCE(SUM(credit_amount), 0), MAX(currency)
        INTO v_ar_credit_total, v_line_currency
      FROM public.journal_entry_lines
      WHERE journal_entry_id = p_journal_entry_id
        AND account_number LIKE '151%'
        AND credit_amount > 0;
    END IF;
  ELSE
    -- Foreign invoice: `amount_in_currency` is the only column quoted in the
    -- invoice's currency. Magnitude from ABS() because a handful of production
    -- rows store the foreign figure negatively while the debit/credit side is
    -- authoritative, and that side is already pinned by the `> 0` predicate.
    --
    -- Three additional aggregates (new) feed the FX residual fallback:
    --   * how many matched-side lines are readable at all: the gate below
    --     must count LINES, not test the sum, because a readable line with
    --     amount_in_currency = 0 sums to 0 while its SEK ledger movement is
    --     real and excluded from the SEK sum: engaging the fallback over it
    --     would understate the settlement and fabricate an FX residual;
    --   * the matched side's raw SEK ledger sum over SEK-booked lines
    --     (label 'SEK' or NULL);
    --   * how many unreadable lines are NOT SEK-booked (third-currency label,
    --     or the invoice's label without a figure): any such line keeps the
    --     fallback disabled.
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
      COALESCE(SUM(CASE WHEN v_entry_side = 'debit' THEN l.debit_amount ELSE l.credit_amount END) FILTER (
        WHERE COALESCE(l.currency, 'SEK') = 'SEK'
      ), 0),
      COUNT(*) FILTER (
        WHERE (l.currency IS DISTINCT FROM v_invoice_currency OR l.amount_in_currency IS NULL)
          AND COALESCE(l.currency, 'SEK') <> 'SEK'
      )
      INTO v_ar_credit_total, v_line_currency, v_unreadable_count, v_unreadable_currency,
           v_readable_count, v_sek_side_total, v_foreign_label_count
    FROM public.journal_entry_lines l
    WHERE l.journal_entry_id = p_journal_entry_id
      AND public.invoice_settlement_line(v_settlement_side, l.account_number, v_card_claims)
      AND (CASE WHEN v_entry_side = 'debit' THEN l.debit_amount ELSE l.credit_amount END) > 0;

    IF COALESCE(v_unreadable_count, 0) > 0 THEN
      -- A stated share needs the voucher's side in the invoice's currency.
      -- The fallback below reads a kronor voucher as the settlement of the
      -- invoice's WHOLE remainder and books the kursdifferens from that; the
      -- kronor behind a part of it are not in the books, so a share would
      -- book a kursdifferens on a guess. Answered before the fallback, so the
      -- caller reads why and not a deviation the share itself produced.
      IF v_amount IS NOT NULL THEN
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'LINK_VOUCHER_CURRENCY_MISMATCH',
          'details', jsonb_build_object(
            'invoice_currency', v_invoice.currency,
            'line_currency', v_unreadable_currency,
            'reason', 'amount_needs_invoice_currency'
          )
        );
      END IF;
      -- FX residual fallback (new): the voucher settles the invoice in plain
      -- kronor. Engage only in the unambiguous case; see the header comment.
      -- The readable gate counts LINES (see the aggregate comment): with
      -- zero readable lines, v_sek_side_total is provably the FULL
      -- matched-side ledger sum and v_line_currency is NULL by construction.
      -- Both sides are unambiguous now that the side follows the invoice's
      -- own booking: a booked invoice (accrual, or a kontantmetod carry) is
      -- read on its 151x credit and trued up below, an unbooked kontantmetod
      -- invoice on its 19xx debit with nothing to true up. Before #3440 a
      -- booked kontantmetod invoice was read on the 19xx side and had to be
      -- refused here.
      IF v_settlement_side IN ('ar_credit', 'bank_debit')
         AND COALESCE(v_readable_count, 0) = 0
         AND COALESCE(v_foreign_label_count, 0) = 0
         AND v_sek_side_total > 0
         AND v_invoice.exchange_rate IS NOT NULL
         AND v_invoice.exchange_rate > 0
         AND v_invoice.exchange_rate < 100000
      THEN
        v_sek_side_total := ROUND(v_sek_side_total * 100) / 100;
        v_booked_sek := ROUND(v_remaining * v_invoice.exchange_rate * 100) / 100;
        -- Same 10% deviation band as match_batch_allocate: outside it the
        -- voucher is simply the wrong voucher (e.g. 1 000 kr against a
        -- 1 000 EUR remainder), not an FX difference.
        IF ABS(v_sek_side_total - v_booked_sek) > v_booked_sek * 0.10 THEN
          RETURN jsonb_build_object(
            'ok', false,
            'code', 'LINK_VOUCHER_CURRENCY_MISMATCH',
            'details', jsonb_build_object(
              'invoice_currency', v_invoice.currency,
              'line_currency', v_unreadable_currency,
              'reason', 'fx_deviation_too_large',
              'expected_sek', v_booked_sek,
              'voucher_sek', v_sek_side_total
            )
          );
        END IF;
        -- The receivable side books the residual verifikat below; the 19xx
        -- side never does. Only an invoice that was never booked reads the
        -- 19xx side, so there is no receivable for a kursdifferens to arise
        -- against: the revenue is already in the books at the rate the money
        -- actually moved, and the link settles the full remaining and writes
        -- no new bookkeeping at all.
        v_fx_fallback := true;
        v_fx_settled := (v_settlement_side = 'ar_credit');
        v_fx_diff := ROUND((v_booked_sek - v_sek_side_total) * 100) / 100;
        -- The voucher settles the FULL remaining (match_batch_allocate's
        -- cross-currency convention); the residual verifikat below trues up
        -- the receivable. v_line_currency is NULL here (no readable line),
        -- so the label guard further down passes by COALESCE.
        v_ar_credit_total := ROUND(v_remaining * 100) / 100;
        v_payment_rate := ROUND((v_sek_side_total / v_remaining) * 1000000) / 1000000;
      ELSE
        -- Fail CLOSED, exactly as before, on everything the fallback cannot
        -- read unambiguously: mixed readable/SEK vouchers, third-currency
        -- labels, an invoice-labelled line without a figure, or a
        -- missing/insane exchange rate.
        RETURN jsonb_build_object(
          'ok', false,
          'code', 'LINK_VOUCHER_CURRENCY_MISMATCH',
          'details', jsonb_build_object(
            'invoice_currency', v_invoice.currency,
            'line_currency', v_unreadable_currency
          )
        );
      END IF;
    END IF;
  END IF;

  v_ar_credit_total := ROUND(v_ar_credit_total * 100) / 100;

  IF v_ar_credit_total <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_NO_AR_CREDIT');
  END IF;

  -- On the bank_debit side the verifikat must book this invoice's sale or its
  -- receivable, not a private withdrawal or an owner's deposit that happens
  -- to debit 19xx or 2013: invoice_voucher_books_sale() (#146). Before any
  -- write, so a refused link changes nothing.
  IF v_settlement_side = 'bank_debit' AND NOT public.invoice_voucher_books_sale(
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'account_number', l.account_number,
              'debit_amount', l.debit_amount,
              'credit_amount', l.credit_amount)), '[]'::jsonb)
       FROM public.journal_entry_lines l
      WHERE l.journal_entry_id = p_journal_entry_id),
    ARRAY(SELECT DISTINCT it.revenue_account
            FROM public.invoice_items it
           WHERE it.invoice_id = p_invoice_id
             AND it.revenue_account IS NOT NULL),
    v_card_claims
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_NO_SALE');
  END IF;

  -- Label guard, still load-bearing, but no longer as a unit check:
  -- v_ar_credit_total is already in the invoice's currency. What it catches
  -- now is a counterparty discriminator, a matched line stamped with some
  -- other document's currency. Always passes on a foreign invoice, because
  -- only same-labelled lines could be read at all. Both sides compare the
  -- RESOLVED v_invoice_currency, never the raw nullable column: with the raw
  -- column, a legacy NULL-currency invoice (which has always meant SEK) hit
  -- 'SEK' IS DISTINCT FROM NULL = true and an ordinary domestic payment
  -- raised LINK_VOUCHER_CURRENCY_MISMATCH forever.
  IF COALESCE(v_line_currency, v_invoice_currency) IS DISTINCT FROM v_invoice_currency THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'LINK_VOUCHER_CURRENCY_MISMATCH',
      'details', jsonb_build_object(
        'invoice_currency', v_invoice.currency,
        'line_currency', v_line_currency
      )
    );
  END IF;

  -- Capacity, on both sides: what the settlement side has left after the rows
  -- that already point at this verifikat for OTHER invoices, whichever path
  -- wrote them. One verifikat may settle several invoices, but its rows can
  -- never add up to more than the side they settle against. This invoice's
  -- own row is left to the already-linked guard below, so a repeated link
  -- keeps its own answer.
  v_side_key := CASE WHEN v_settlement_side = 'bank_debit' THEN 'bank_debit' ELSE 'ar_credit' END;
  SELECT
    COALESCE(SUM(p.amount) FILTER (WHERE COALESCE(p.currency, 'SEK') = v_invoice_currency), 0),
    COUNT(*) FILTER (WHERE COALESCE(p.currency, 'SEK') <> v_invoice_currency),
    COUNT(*)
    INTO v_used, v_used_other_currency, v_used_rows
  FROM public.invoice_payments p
  WHERE p.company_id = p_company_id
    AND p.journal_entry_id = p_journal_entry_id
    AND p.invoice_id <> p_invoice_id;

  IF v_fx_fallback AND v_used_rows > 0 THEN
    -- The kronor voucher was read as settling THIS invoice's full remaining;
    -- it cannot also be the settlement of another one.
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_FULLY_ALLOCATED',
      'details', jsonb_build_object('linked_rows', v_used_rows));
  END IF;
  IF v_used_other_currency > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'LINK_VOUCHER_CURRENCY_MISMATCH',
      'details', jsonb_build_object(
        'invoice_currency', v_invoice.currency,
        'reason', 'voucher_settles_other_currency'
      )
    );
  END IF;
  v_used := ROUND(v_used * 100) / 100;
  v_side_total := v_ar_credit_total;

  -- The credit on a kreditfaktura's own verifikat is spent by a refund as
  -- well as by payment rows here: the refund's verifikat is another one, so
  -- it is read off the credit note's paid_amount (negative, creditNotePaidBack).
  -- The row lock orders this link with a refund of the same credit
  -- (credit_note_refund_within_credit, 20261227193710).
  SELECT c.total, c.paid_amount INTO v_credit
  FROM public.invoices c
  WHERE c.company_id = p_company_id
    AND c.journal_entry_id = p_journal_entry_id
    AND c.credited_invoice_id IS NOT NULL
    AND c.id <> p_invoice_id
  FOR UPDATE;
  IF FOUND THEN
    v_refunded := GREATEST(0, ROUND(-COALESCE(v_credit.paid_amount, 0), 2));
  END IF;
  IF v_refunded > 0 THEN
    -- A credit used up to its total is spent, whatever öre its verifikat
    -- rounded; the kronor fallback reads the whole verifikat or none of it.
    IF v_fx_fallback OR ABS(v_credit.total) - v_refunded - v_used <= 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_FULLY_ALLOCATED',
        'details', jsonb_build_object(v_side_key, v_side_total, 'already_linked', v_used, 'refunded', v_refunded));
    END IF;
    v_used := v_used + v_refunded;
  END IF;
  IF v_ar_credit_total - v_used <= 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_FULLY_ALLOCATED',
      'details', jsonb_build_object(v_side_key, v_side_total, 'already_linked', v_used));
  END IF;
  -- From here on v_ar_credit_total is what the voucher has LEFT.
  v_ar_credit_total := ROUND((v_ar_credit_total - v_used) * 100) / 100;

  -- The öresavrundning the invoice's own verifikat already booked (1510 at
  -- the rounded "Att betala", the öre on 3740): the remainder less what 151x
  -- carries for it, inside the öre band, else 0 (bookedOreRounding over
  -- carriedSekOf, the rule match_batch_allocate and book_counterparty_setoff
  -- read). Read only for a SEK invoice settled on its 151x side with öre in
  -- its remainder or its total (hasOreToRound, 20261127121500): the total
  -- too, since a part payment can leave whole kronor open while 151x still
  -- carries the issue's öre. When it is there, the voucher that clears what
  -- 151x carries is the payment of the whole remainder: a payment booked at
  -- the rounded amount, or a kreditfaktura whose verifikat mirrored the
  -- rounding.
  v_receivable := ROUND(v_remaining * 100) / 100;
  IF v_invoice_currency = 'SEK'
     AND v_settlement_side = 'ar_credit'
     AND (v_receivable <> trunc(v_receivable)
          OR ROUND(COALESCE(v_invoice.total, 0), 2) <> trunc(ROUND(COALESCE(v_invoice.total, 0), 2))) THEN
    v_carried := public.document_carried_sek(p_company_id, 'customer', p_invoice_id);
    IF (v_carried ->> 'ok')::boolean THEN
      v_booked_ore := public.ore_settlement_residual(v_receivable, (v_carried ->> 'sek')::numeric);
    END IF;
    v_receivable := ROUND((v_receivable - v_booked_ore) * 100) / 100;
  END IF;
  -- Only a voucher with exactly what 151x carries left: then the whole of it
  -- is this invoice's, and nothing of it is left for another one. A voucher
  -- with more or less left is judged on the remainder, as before. With no
  -- stated share, or a share of the whole remainder or of what 151x carries
  -- (the rounded amount the customer was asked to pay).
  IF v_booked_ore <> 0 AND ABS(v_ar_credit_total - v_receivable) <= 0.005 THEN
    v_clears_carried := v_amount IS NULL
      OR ABS(v_amount - ROUND(v_remaining * 100) / 100) <= 0.005
      OR ABS(v_amount - v_receivable) <= 0.005;
  END IF;

  -- A remainder under one krona the voucher itself wrote off (20261130035000):
  -- a SEK invoice read on the 19xx side (a kontantmetod invoice the ledger
  -- never carried) whose verifikat debited less money than the remainder, by
  -- a gap inside the öre band (ore_settlement_residual: strictly under one
  -- krona), and debited exactly that gap to an account that neither settles
  -- (19xx, 2013, v_card_claims: invoice_settlement_line) nor is a kundfordran (151x): 3740
  -- Öres- och kronutjämning, or a write-off account. The gap is already in
  -- the books, so the link settles the invoice in full and posts nothing.
  -- Only when no other invoice's payment row points at the verifikat, so the
  -- written-off line can only be this invoice's, and with no stated share,
  -- or a share of the whole remainder or of the money the verifikat holds.
  -- On the 151x side a write-off in the verifikat credits 151x and is
  -- already in what it settles; a gap left there is still on 151x. A gap of
  -- one krona or more, or none, links as before (ore_settlement_residual
  -- answers 0).
  IF NOT v_clears_carried
     AND v_invoice_currency = 'SEK'
     AND v_settlement_side = 'bank_debit'
     AND v_used_rows = 0
     AND (v_amount IS NULL
          OR ABS(v_amount - ROUND(v_remaining * 100) / 100) <= 0.005
          OR ABS(v_amount - v_ar_credit_total) <= 0.005) THEN
    v_written_off := public.ore_settlement_residual(v_remaining, v_ar_credit_total);
    IF v_written_off > 0 THEN
      v_clears_written_off := EXISTS (
        SELECT 1
          FROM public.journal_entry_lines l
         WHERE l.journal_entry_id = p_journal_entry_id
           AND NOT public.invoice_settlement_line('bank_debit', l.account_number, v_card_claims)
           AND l.account_number NOT LIKE '151%'
           AND ROUND(l.debit_amount, 2) = v_written_off
      );
    END IF;
  END IF;

  -- Both sides are now in the invoice's currency.
  IF v_clears_carried OR v_clears_written_off THEN
    -- The voucher's rest is what 151x carries, or the money of a verifikat
    -- that wrote the rest off itself: the invoice settles in full.
    NULL;
  ELSIF v_amount IS NULL THEN
    -- No stated share: nothing is split on a guess. What the voucher has left
    -- must fit inside the invoice's remainder. Details as before this change.
    IF v_ar_credit_total > v_remaining + 0.005 THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
        'details', jsonb_build_object(
          'ar_credit', v_ar_credit_total,
          'remaining', ROUND(v_remaining * 100) / 100
        )
      );
    END IF;
  ELSE
    -- A stated share: bounded by the invoice's remainder and by what the
    -- voucher has left. The rest of the voucher stays available.
    IF v_amount > v_remaining + 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_AMOUNT_EXCEEDS_REMAINING',
        'details', jsonb_build_object(
          'amount', v_amount,
          'remaining', ROUND(v_remaining * 100) / 100));
    END IF;
    IF v_amount > v_ar_credit_total + 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_AMOUNT_EXCEEDS_VOUCHER',
        'details', jsonb_build_object(
          'amount', v_amount,
          'available', v_ar_credit_total,
          v_side_key, v_side_total,
          'already_linked', v_used));
    END IF;
  END IF;

  -- 4. Reject re-link of the same voucher to the same invoice. Authoritative
  --    under the FOR UPDATE lock; the partial unique index
  --    idx_invoice_payments_je_inv_unique stays as the last line of defence
  --    for non-RPC writers.
  IF EXISTS (
    SELECT 1 FROM public.invoice_payments
    WHERE company_id = p_company_id
      AND invoice_id = p_invoice_id
      AND journal_entry_id = p_journal_entry_id
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_VOUCHER_ALREADY_LINKED');
  END IF;

  -- 4b. Book the FX residual as its OWN verifikat: the linked voucher is
  --     posted and immutable, so the difference between the receivable's
  --     booked kronor and the kronor the voucher settled cannot live inside
  --     it. Placed AFTER every guard so a rejected link never creates a
  --     verifikat; the RPC body is one transaction, so a later failure rolls
  --     it back. v_fx_diff is öre-rounded from öre-rounded inputs: it is
  --     either exactly 0.00 (nothing to book) or >= 0.01.
  IF v_fx_settled AND ABS(v_fx_diff) > 0.005 THEN
    -- Counter-leg account: the AR account the voucher actually settled
    -- (largest matched-side line). Non-null: the fallback required
    -- v_sek_side_total > 0, so at least one such line exists.
    SELECT l.account_number INTO v_fx_account
    FROM public.journal_entry_lines l
    WHERE l.journal_entry_id = p_journal_entry_id
      AND l.account_number LIKE v_account_prefix || '%'
      AND l.credit_amount > 0
    ORDER BY l.credit_amount DESC, l.account_number ASC
    LIMIT 1;

    -- Same period resolution + openness check as match_batch_allocate: the
    -- residual is dated on the payment voucher's entry_date so the FX result
    -- lands in the period the settlement happened in.
    SELECT fp.id, fp.is_closed, fp.locked_at
      INTO v_fiscal_period_id, v_period_is_closed, v_period_locked_at
    FROM public.fiscal_periods fp
    WHERE fp.company_id = p_company_id
      AND v_voucher.entry_date BETWEEN fp.period_start AND fp.period_end
    ORDER BY fp.period_start DESC
    LIMIT 1;

    IF v_fiscal_period_id IS NULL THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'LINK_VOUCHER_CURRENCY_MISMATCH',
        'details', jsonb_build_object(
          'invoice_currency', v_invoice.currency,
          'reason', 'fx_residual_no_fiscal_period',
          'entry_date', v_voucher.entry_date
        )
      );
    END IF;
    IF v_period_is_closed OR v_period_locked_at IS NOT NULL THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'LINK_VOUCHER_CURRENCY_MISMATCH',
        'details', jsonb_build_object(
          'invoice_currency', v_invoice.currency,
          'reason', 'fx_residual_period_locked',
          'fiscal_period_id', v_fiscal_period_id
        )
      );
    END IF;

    v_inv_number_short := LEFT(COALESCE(v_invoice.invoice_number, ''), 32);
    -- Both residual legs belong to this one invoice, so both carry its
    -- dimension bag, as every leg of the TypeScript payment voucher does
    -- (createInvoicePaymentJournalEntry): the kursdifferens stays inside the
    -- project's or cost centre's result.
    v_doc_dims := public.coerce_dimensions_bag(v_invoice.default_dimensions);
    v_fx_entry_id := gen_random_uuid();
    INSERT INTO public.journal_entries
      (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
       entry_date, description, source_type, status)
    VALUES
      (v_fx_entry_id, v_acting_user, p_company_id, v_fiscal_period_id, 0, 'A',
       v_voucher.entry_date, 'Valutakursdifferens faktura ' || v_inv_number_short,
       'invoice_paid', 'draft');

    -- The posting port's events: sale.payment_received of the
    -- invoice. Linked to the draft
    -- before commit_journal_entry draws its number (20261018210000).
    PERFORM public.link_business_events_to_draft(
      p_company_id, v_fx_entry_id, p_event_ids, 'produced', p_event_mode);

    IF v_fx_diff > 0 THEN
      -- Settled below booked value: loss. Dr 7960 / Cr AR, the polarity
      -- match_batch_allocate books for a customer allocation under booked_sek.
      INSERT INTO public.journal_entry_lines
        (journal_entry_id, account_number, debit_amount, credit_amount, currency,
         sort_order, line_description, dimensions)
      VALUES
        (v_fx_entry_id, '7960', v_fx_diff, 0, 'SEK', 0,
         'Valutakursförlust ' || v_inv_number_short, v_doc_dims),
        (v_fx_entry_id, v_fx_account, 0, v_fx_diff, 'SEK', 1,
         'Faktura ' || v_inv_number_short || ' (' || v_invoice_currency || ')', v_doc_dims);
    ELSE
      -- Settled above booked value: gain. Dr AR / Cr 3960.
      INSERT INTO public.journal_entry_lines
        (journal_entry_id, account_number, debit_amount, credit_amount, currency,
         sort_order, line_description, dimensions)
      VALUES
        (v_fx_entry_id, v_fx_account, ABS(v_fx_diff), 0, 'SEK', 0,
         'Faktura ' || v_inv_number_short || ' (' || v_invoice_currency || ')', v_doc_dims),
        (v_fx_entry_id, '3960', 0, ABS(v_fx_diff), 'SEK', 1,
         'Valutakursvinst ' || v_inv_number_short, v_doc_dims);
    END IF;

    -- WHO: the actor the application door passes (commitInvoiceVoucherLink).
    SELECT voucher_number INTO v_fx_voucher_number
    FROM public.commit_journal_entry(p_company_id, v_fx_entry_id, NULL, NULL, p_actor_type, p_actor_label);
  END IF;

  -- 5. Compute the advance: the stated share, or all the voucher has left;
  --    never more than the invoice's remainder or the voucher's capacity (the
  --    half-öre tolerance of the guards above is clamped away here). A
  --    settlement in full on what 151x carries pays the whole remainder and
  --    takes all the voucher has left. Its payment row then differs from the
  --    151x credit by the öre the issue verifikat booked: more than the
  --    credit when rounded down (a later link finds the voucher used up),
  --    less when rounded up. A settlement on a remainder the voucher wrote
  --    off itself does the same: the row is the whole remainder, the 19xx
  --    debit plus the write-off.
  IF v_clears_carried OR v_clears_written_off THEN
    v_payment_amount := ROUND(v_remaining * 100) / 100;
    v_cleared := v_ar_credit_total;
  ELSE
    v_payment_amount := LEAST(COALESCE(v_amount, v_ar_credit_total), v_ar_credit_total, ROUND(v_remaining * 100) / 100);
    v_cleared := v_payment_amount;
  END IF;
  v_new_remaining := GREATEST(0,
    ROUND((v_remaining - v_payment_amount) * 100) / 100
  );
  v_new_paid := ROUND((COALESCE(v_invoice.paid_amount, 0) + v_payment_amount) * 100) / 100;
  v_is_fully_paid := v_new_remaining <= 0.005;
  v_new_status := CASE WHEN v_is_fully_paid THEN 'paid' ELSE 'partially_paid' END;

  -- 6. Apply both writes. The RPC body is one transaction; a failure on the
  --    INSERT triggers PG's own rollback of the UPDATE: no manual rollback
  --    path needed.
  UPDATE public.invoices
  SET status = v_new_status,
      paid_at = CASE WHEN v_is_fully_paid THEN
        ((v_voucher.entry_date::timestamp + interval '12 hours') AT TIME ZONE 'UTC')
      ELSE paid_at END,
      paid_amount = v_new_paid,
      remaining_amount = v_new_remaining,
      updated_at = v_now
  WHERE id = p_invoice_id;

  -- The payment row persists the RESOLVED currency: writing the raw column
  -- would store NULL for a legacy NULL-currency invoice, and the payment's
  -- unit is a fact this row must state, not inherit as "unknown".
  -- payment_exchange_rate carries the effective settlement rate on the FX
  -- fallback (settled_sek / remaining) and stays NULL on every other path.
  INSERT INTO public.invoice_payments (
    user_id, company_id, invoice_id, payment_date, amount, currency,
    exchange_rate, payment_exchange_rate, journal_entry_id, transaction_id, notes,
    link_basis, link_evidence
  ) VALUES (
    v_acting_user, p_company_id, p_invoice_id, v_voucher.entry_date,
    v_payment_amount, v_invoice_currency, v_invoice.exchange_rate, v_payment_rate,
    p_journal_entry_id, NULL, p_notes,
    public.resolve_link_basis('user_confirmed', p_actor_type), NULL
  )
  RETURNING id INTO v_payment_id;

  RETURN jsonb_build_object(
    'ok', true,
    'payment_id', v_payment_id,
    'invoice_status', v_new_status,
    'paid_amount', v_new_paid,
    'remaining_amount', v_new_remaining,
    'payment_amount', v_payment_amount,
    'journal_entry_id', p_journal_entry_id,
    'currency', v_invoice_currency,
    'payment_date', v_voucher.entry_date,
    'voucher_remaining', ROUND((v_ar_credit_total - v_cleared) * 100) / 100,
    'fx_settled_sek', CASE WHEN v_fx_settled THEN v_sek_side_total END,
    'fx_residual_sek', CASE WHEN v_fx_settled THEN v_fx_diff END,
    'fx_journal_entry_id', v_fx_entry_id,
    'fx_voucher_number', v_fx_voucher_number
  );
END;
$function$;

COMMENT ON FUNCTION public.link_invoice_to_voucher(uuid, uuid, uuid, uuid, text, numeric, text, text, uuid[], text) IS
  'Link a posted verifikat to a customer invoice as its payment. The settlement side comes from invoice_settlement_side(): the debit on 19xx, on the owner''s 2013 (20261031225028) or on the claim on a card acquirer, 1686 / 1580 (20261206220000) and every account the company''s webshop stores book a payment method to that is such a claim (card_acquirer_receivable_accounts(), 20261207160000), as invoice_settlement_line() names them, for a kontantmetod company''s invoice with no booking verifikat, the 151x credit otherwise (faktureringsmetoden, and a kontantmetod invoice carried over the year end or otherwise booked). The matched amount is resolved in the INVOICE''S currency: the raw ledger column on a SEK invoice, ABS(amount_in_currency) on a foreign one. A foreign invoice settled by a plain-SEK voucher (within 10% of remaining * exchange_rate) is treated as fully settled; on the 151x side the FX residual is booked as its own verifikat to 7960 (loss) / 3960 (gain), both lines carrying the invoice''s default_dimensions (coerce_dimensions_bag), on the 19xx side nothing is booked; every other unreadable case is refused. On the bank_debit side the verifikat must also book the invoice''s sale or receivable and must not pay a card claim (the same accounts) out to 19xx or 2013 in the same verifikat (invoice_voucher_books_sale(), #146, 20261206220000, 20261207160000), else LINK_VOUCHER_NO_SALE. p_event_ids (the posting port''s sale.payment_received event) are linked to the kursdifferens verifikat before its number is drawn, when one is posted; p_event_mode strict makes a refused link fail the call, anything else logs it (20261018210300). On both sides the voucher''s settlement side is reduced by invoice_payments rows that already point at it for other invoices: one verifikat may settle several invoices, never for more than it holds. p_amount states this invoice''s share (invoice currency, bounded by the invoice''s remainder and by what the voucher has left; not on the SEK-booked fallback); without it what the voucher has left must fit inside the remainder (20261026007000). A SEK invoice whose issue verifikat booked the öresavrundning (151x at the rounded amount, the öre on 3740) is settled in full by a voucher that has exactly what 151x carries for it left (document_carried_sek): with no share, or with a share of the whole remainder or of what 151x carries; the payment row pays the whole remainder (20261126170500). A kreditfaktura''s own verifikat is also reduced by what the credit note has paid back to the customer (its paid_amount), under a lock on the credit note, so one credit is never both refunded and used on another invoice (20261227193710).';

-- SECURITY INVOKER: a session reads the payment rows of its own company, which
-- are the only ones that can name the credit note's verifikat.
CREATE FUNCTION public.credit_note_refund_within_credit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_used numeric;
BEGIN
  SELECT COALESCE(SUM(p.amount), 0) INTO v_used
    FROM public.invoice_payments p
   WHERE p.company_id = NEW.company_id
     AND p.journal_entry_id = NEW.journal_entry_id
     AND p.invoice_id <> NEW.id
     AND COALESCE(p.currency, 'SEK') = COALESCE(NEW.currency, 'SEK');
  IF v_used > 0 AND v_used - NEW.paid_amount - ABS(NEW.total) >= 1 THEN
    RAISE EXCEPTION 'CREDIT_NOTE_CREDIT_USED'
      USING ERRCODE = 'PT409',
            HINT = 'The credit already pays another invoice: refund only what is left of it.',
            DETAIL = NEW.id::text;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.credit_note_refund_within_credit() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.credit_note_refund_within_credit() IS
  'Refuses a refund on a kreditfaktura (paid_amount moved further below zero) that together with the payment rows naming its verifikat on other invoices takes more than its credit (CREDIT_NOTE_CREDIT_USED). The other half of link_invoice_to_voucher''s count, for a link and a refund that run at the same time (20261227193710).';

CREATE TRIGGER credit_note_refund_within_credit
  BEFORE UPDATE OF paid_amount ON public.invoices
  FOR EACH ROW
  WHEN (NEW.credited_invoice_id IS NOT NULL
        AND NEW.journal_entry_id IS NOT NULL
        AND NEW.paid_amount < COALESCE(OLD.paid_amount, 0))
  EXECUTE FUNCTION public.credit_note_refund_within_credit();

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

  -- On ap_debit: a supplier's credit kept as an invoice of its own (below
  -- zero, not a flagged credit note) debits 244x on its registration, but the
  -- credit is that invoice's open balance. Linked here it would pay this
  -- invoice while the balance stays, to be set off or paid back again. It is
  -- set off (Kvitta), which settles both (20261227193710). A flagged credit note
  -- has no balance of its own, so its verifikat is linked as before.
  IF v_settlement_side = 'ap_debit' AND EXISTS (
       SELECT 1 FROM public.supplier_invoices r
       WHERE r.company_id = p_company_id
         AND r.registration_journal_entry_id = p_journal_entry_id
         AND r.id <> p_supplier_invoice_id
         AND r.total < 0
         AND NOT COALESCE(r.is_credit_note, false)
     ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LINK_SI_VOUCHER_OPEN_CREDIT',
      'details', jsonb_build_object('source_type', v_voucher.source_type));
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
  'Link a posted verifikat to an OPEN supplier invoice as its payment. The settlement side comes from supplier_invoice_settlement_side(): the 244x debit, or the 19xx credit for a kontantmetod company''s invoice with no registration verifikat. On that side a credit on the owner''s private funds (2018, 2893) settles too, on a verifikat that books a purchase (supplier_invoice_settlement_line(), supplier_invoice_voucher_books_purchase(), 20261114070000). The amount is resolved in the INVOICE''S currency (raw ledger column on SEK, ABS(amount_in_currency) on a foreign one). A foreign invoice paid by a plain-SEK voucher (within 10% of remaining * exchange_rate) is treated as fully settled; on the 244x side the FX residual is booked as its own verifikat to 3960 / 7960, both lines carrying the invoice''s default_dimensions (coerce_dimensions_bag), on the 19xx side nothing is booked. On both sides the voucher''s settlement side is reduced by payment rows that already point at it for other invoices: one verifikat may pay several invoices, never for more than it holds. p_amount states this invoice''s share (invoice currency, bounded by the invoice''s remainder and by what the voucher has left; not on the SEK-booked fallback); without it what the voucher has left must fit inside the remainder. On the 19xx side a posted kontantmetod cut-off the row would contradict refuses. For an ALREADY settled invoice use attach_supplier_invoice_settlement_voucher. p_event_ids (the posting port''s purchase.paid event) are linked to the kursdifferens verifikat before its number is drawn, when one is posted; p_event_mode strict makes a refused link fail the call, anything else logs it (20261018210400). p_link_basis is the basis the door names for the payment row, resolved against the actor: user_confirmed unless a rule or an import made the pair (20261101045830). An invoice below zero (supplier_invoice_settlement_side() = ap_credit) settles on a 244x CREDIT, the money the supplier pays back or a set-off: its remainder is read above zero, the payment row, paid_amount and remaining_amount carry its sign, capacity counts each side''s own rows, and a kronor-only credit on a foreign one is refused (20261210002000). On ap_debit the registration verifikat of a supplier credit kept as an invoice below zero is refused (LINK_SI_VOUCHER_OPEN_CREDIT): that credit is set off, which settles both (20261227193710).';

NOTIFY pgrst, 'reload schema';
