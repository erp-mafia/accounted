-- bulk_book_transactions, link to a posted verifikat (link_existing): rows
-- in one other currency than kronor may be linked, measured in that
-- currency. A new samlingsverifikat over them stays refused.
--
-- Why. A Stripe balance in USD brings its rows in in USD, and a webshop
-- day verifikat books the day's sales on that account. Several rows settle
-- one day, but this door refused every foreign batch
-- (BULK_BOOK_FOREIGN_CURRENCY), so they could only be linked one at a time,
-- and a verifikat whose line states no foreign amount takes only one row
-- per direction (fitsBankLeg, src/lib/transactions/voucher-bank-leg.ts).
--
-- The rule.
--   * A new samlingsverifikat (p_new_entry) over foreign rows: refused as
--     before. Its lines would be kronor with no rate.
--   * A link of foreign rows: posts nothing, so there is no rate to apply.
--     On each ledger the rows settle on, every line of the verifikat must
--     state its amount in the rows' currency (currency label equal to it and
--     amount_in_currency set; the debit/credit side gives the sign), the
--     rule of ledgerLineAmountIn (src/lib/bookkeeping/ledger-line-amount.ts).
--     A line that states none: BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT. Those
--     amounts must net to the rows' sum on the ledger, within half a cent:
--     BULK_BOOK_AMOUNT_MISMATCH otherwise (no residual in the currency).
--     Lines on other accounts are not read: the kronor rule's net over all
--     of 1900-1999 has no single unit to add them in.
--   * Each linked row is stored as its slice, allocated_amount
--     numeric(15,2). A row with more decimals (a currency such as KWD) would
--     be stored rounded: BULK_BOOK_TX_AMOUNT_DECIMALS, before any link.
--   * The bank-leg room (#3507) and the settlement re-check after the link
--     rows measure the lines in the rows' currency. For kronor the
--     expression is debit_amount - credit_amount, as before. The holders
--     were already counted in the rows' currency only.
--
-- What does not change: every kronor result, every other check, refusal,
-- lock, line, voucher number, attribution, link basis, event link and the
-- create_new branch. The signature, SECURITY DEFINER, search_path, owner
-- and grants are as they were. The body is the newest definition
-- (pg_get_functiondef in production equals it, md5 of prosrc checked on
-- 2026-12-08), copied from
--   20261021001900_bulk_book_link_bank_leg_room
-- with the edits marked "foreign link".
--
-- pg-test: tests/pg/bulk-book-link-foreign-currency.pg.test.ts

CREATE OR REPLACE FUNCTION public.bulk_book_transactions(p_tx_ids uuid[], p_existing_journal_entry_id uuid, p_new_entry jsonb, p_company_id uuid, p_user_id uuid DEFAULT NULL::uuid, p_commit_method text DEFAULT NULL::text, p_actor_type text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text, p_event_ids uuid[] DEFAULT NULL::uuid[], p_event_mode text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tx RECORD;
  v_bank_context jsonb;
  -- The ledgers the selected rows settle on (v_bank_context), and whether any
  -- of them is a 19xx account: together they say which lines are the bank side.
  v_bank_ledgers text[];
  v_bank_ledger_in_19xx boolean;
  v_tx_date date;
  v_total_amount numeric := 0;
  v_total_amount_abs numeric;
  v_direction text;
  v_tx_count int := 0;

  -- Currency homogeneity (BFL 4 kap 6 §). A separate "seen" flag rather
  -- than a NULL check on v_currency: the first row's currency can itself
  -- be NULL, and that must still pin the batch to SEK for the rest.
  v_currency text;
  v_currency_seen boolean := false;

  v_voucher RECORD;
  v_voucher_bank_net numeric := 0;
  -- #3507: the first settlement ledger whose bank leg the rows do not fit in.
  v_leg RECORD;
  -- foreign link: the first settlement ledger a link in another currency cannot
  -- be measured on, or whose lines do not move by the rows' sum in it.
  v_fx RECORD;
  -- foreign link: the first row whose amount its link slice, allocated_amount
  -- numeric(15,2), cannot hold exactly.
  v_fx_uneven_tx uuid;

  v_fiscal_period_id uuid;
  v_period_is_closed boolean;
  v_period_locked_at timestamptz;

  v_journal_entry_id uuid;
  v_voucher_series text := 'A';
  v_voucher_number int;
  v_entry_description text;

  v_line jsonb;
  v_line_account text;
  v_line_debit numeric;
  v_line_credit numeric;
  v_line_currency text;
  v_line_dims jsonb;
  v_lines_total_debit numeric := 0;
  v_lines_total_credit numeric := 0;
  v_lines_bank_net numeric := 0;
  v_sort_order int := 0;

  v_docs_linked int := 0;
  v_target_je uuid;

  v_invalid_accounts text[];

  v_now timestamptz := now();
  v_caller uuid;
BEGIN
  -- Actor resolution. p_user_id is an assertion by the caller, so it is
  -- honored only for the service role (the pending-operations commit path
  -- runs on createServiceClientNoCookies, where auth.uid() is NULL). Any
  -- other caller is pinned to its own auth.uid(): an authenticated
  -- PostgREST caller cannot impersonate another member. Mirrors
  -- match_batch_allocate (20260817150000) and undo_sie_import.
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_UNAUTHORIZED');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = v_caller AND company_id = p_company_id
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_UNAUTHORIZED');
  END IF;

  IF p_tx_ids IS NULL OR array_length(p_tx_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_NO_TXS');
  END IF;

  IF (p_existing_journal_entry_id IS NULL AND p_new_entry IS NULL)
     OR (p_existing_journal_entry_id IS NOT NULL AND p_new_entry IS NOT NULL) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_INVALID_PAYLOAD');
  END IF;

  PERFORM public.lock_cash_account_booking_state(p_company_id);

  FOR v_tx IN
    SELECT * FROM public.transactions
    WHERE id = ANY(p_tx_ids) AND company_id = p_company_id
    ORDER BY id
    FOR UPDATE
  LOOP
    v_tx_count := v_tx_count + 1;
    IF v_tx.journal_entry_id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_TX_ALREADY_BOOKED',
        'details', jsonb_build_object('tx_id', v_tx.id));
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.transaction_voucher_links tvl
      WHERE tvl.transaction_id = v_tx.id
    ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_TX_ALREADY_BOOKED',
        'details', jsonb_build_object('tx_id', v_tx.id, 'via', 'transaction_voucher_links'));
    END IF;
    IF v_tx.amount = 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_TX_ZERO_AMOUNT',
        'details', jsonb_build_object('tx_id', v_tx.id));
    END IF;

    IF v_tx_date IS NULL THEN
      v_tx_date := v_tx.date;
    -- crm#1171: one date only for a new samlingsverifikat; a link may carry
    -- rows of several dates (one samlingsfaktura settled by many rows).
    ELSIF v_tx_date <> v_tx.date AND p_new_entry IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_DATE_MISMATCH',
        'details', jsonb_build_object('first_date', v_tx_date, 'other_date', v_tx.date));
    END IF;

    -- Mixed currencies cannot be added into v_total_amount below.
    IF NOT v_currency_seen THEN
      v_currency := COALESCE(v_tx.currency, 'SEK');
      v_currency_seen := true;
    ELSIF v_currency <> COALESCE(v_tx.currency, 'SEK') THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_MIXED_CURRENCY',
        'details', jsonb_build_object(
          'currencies', jsonb_build_array(v_currency, COALESCE(v_tx.currency, 'SEK'))));
    END IF;

    IF v_direction IS NULL THEN
      v_direction := CASE WHEN v_tx.amount > 0 THEN 'income' ELSE 'expense' END;
    ELSIF (v_direction = 'income' AND v_tx.amount < 0)
       OR (v_direction = 'expense' AND v_tx.amount > 0) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_DIRECTION_MISMATCH',
        'details', jsonb_build_object('expected', v_direction, 'tx_id', v_tx.id));
    END IF;

    v_total_amount := v_total_amount + v_tx.amount;
  END LOOP;

  IF v_tx_count = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_TXS_NOT_FOUND');
  END IF;

  IF v_tx_count <> COALESCE(array_length(p_tx_ids, 1), 0) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_TXS_NOT_FOUND',
      'details', jsonb_build_object('expected', array_length(p_tx_ids, 1), 'found', v_tx_count));
  END IF;

  -- A new samlingsverifikat over a homogeneous foreign batch is refused too.
  -- The debit/credit columns written below are ALWAYS kronor and this
  -- function has no exchange rate: letting a EUR selection through would
  -- post its foreign magnitudes as SEK and every downstream reader
  -- (balansräkning, moms, SIE) would state an amount matching no
  -- affärshändelse. Foreign transactions are booked one at a time through
  -- the FX-aware flows instead.
  -- foreign link: a link to a posted verifikat writes no line. Its rows are
  -- measured against the verifikat's lines in their own currency below.
  v_currency := COALESCE(v_currency, 'SEK');
  IF v_currency <> 'SEK' AND p_existing_journal_entry_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_FOREIGN_CURRENCY',
      'details', jsonb_build_object('currency', v_currency));
  END IF;

  v_total_amount_abs := ABS(v_total_amount);
  v_bank_context := public.capture_bank_booking_context(p_company_id, p_tx_ids);

  SELECT array_agg(DISTINCT c->>'settlement_account'),
         COALESCE(bool_or(length(c->>'settlement_account') = 4
                          AND c->>'settlement_account' BETWEEN '1900' AND '1999'), false)
    INTO v_bank_ledgers, v_bank_ledger_in_19xx
  FROM jsonb_array_elements(v_bank_context) c;

  IF p_existing_journal_entry_id IS NOT NULL THEN
    SELECT * INTO v_voucher FROM public.journal_entries
    WHERE id = p_existing_journal_entry_id AND company_id = p_company_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_JE_NOT_FOUND',
        'details', jsonb_build_object('journal_entry_id', p_existing_journal_entry_id));
    END IF;

    IF v_voucher.status <> 'posted' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_JE_NOT_POSTED',
        'details', jsonb_build_object('status', v_voucher.status));
    END IF;

    IF v_currency = 'SEK' THEN
      SELECT COALESCE(SUM(debit_amount - credit_amount), 0) INTO v_voucher_bank_net
      FROM public.journal_entry_lines
      WHERE journal_entry_id = p_existing_journal_entry_id
        AND (account_number = ANY(v_bank_ledgers)
          OR (v_bank_ledger_in_19xx
            AND length(account_number) = 4
            AND account_number BETWEEN '1900' AND '1999'));

      IF ABS(v_voucher_bank_net - v_total_amount) > 0.005 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_AMOUNT_MISMATCH',
          'details', jsonb_build_object(
            'tx_sum', v_total_amount, 'voucher_bank_net', v_voucher_bank_net));
      END IF;
    ELSE
      -- foreign link: each row is stored as its slice of the verifikat,
      -- allocated_amount numeric(15,2). A row the column cannot hold exactly
      -- (a currency with three decimals) would be stored rounded, and the
      -- slices would no longer sum to the rows: it is refused, not rounded.
      SELECT t.id INTO v_fx_uneven_tx
      FROM public.transactions t
      WHERE t.company_id = p_company_id
        AND t.id = ANY(p_tx_ids)
        AND t.amount <> round(t.amount, 2)
      ORDER BY t.id
      LIMIT 1;

      IF v_fx_uneven_tx IS NOT NULL THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_TX_AMOUNT_DECIMALS',
          'details', jsonb_build_object('tx_id', v_fx_uneven_tx, 'currency', v_currency));
      END IF;

      -- foreign link: rows in another currency. On each ledger the rows settle
      -- on, every line of the verifikat must state its amount in the rows'
      -- currency (currency + amount_in_currency; the debit/credit side gives
      -- the sign: ledgerLineAmountIn, src/lib/bookkeeping/ledger-line-amount.ts),
      -- and those amounts must net to the rows' sum there. The kronor columns
      -- are never compared with a foreign amount, and a line that states none
      -- is refused, not converted at some rate.
      SELECT fx.ledger, fx.tx_sum, fx.net, fx.unmeasurable INTO v_fx
      FROM (
        SELECT g.ledger, g.amount AS tx_sum,
               COALESCE(bool_or(l.id IS NOT NULL
                 AND (l.currency IS DISTINCT FROM v_currency OR l.amount_in_currency IS NULL)), false) AS unmeasurable,
               COALESCE(SUM(CASE WHEN l.currency = v_currency AND l.amount_in_currency IS NOT NULL THEN
                 CASE WHEN l.debit_amount > 0 THEN ABS(l.amount_in_currency)
                      WHEN l.credit_amount > 0 THEN -ABS(l.amount_in_currency)
                      ELSE 0 END END), 0) AS net
        FROM (
          SELECT c->>'settlement_account' AS ledger, SUM((c->>'amount')::numeric) AS amount
          FROM jsonb_array_elements(v_bank_context) c
          GROUP BY c->>'settlement_account'
        ) g
        LEFT JOIN public.journal_entry_lines l
          ON l.journal_entry_id = p_existing_journal_entry_id
         AND l.account_number = g.ledger
        GROUP BY g.ledger, g.amount
      ) fx
      WHERE fx.unmeasurable OR ABS(fx.net - fx.tx_sum) > 0.005
      ORDER BY fx.ledger
      LIMIT 1;

      IF FOUND AND v_fx.unmeasurable THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT',
          'details', jsonb_build_object('account', v_fx.ledger, 'currency', v_currency));
      ELSIF FOUND THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_AMOUNT_MISMATCH',
          'details', jsonb_build_object(
            'tx_sum', v_total_amount, 'voucher_bank_net', v_fx.net,
            'account', v_fx.ledger, 'account_tx_sum', v_fx.tx_sum, 'currency', v_currency));
      END IF;
    END IF;

    -- #3507: the rows must fit in what other bank rows leave of the
    -- verifikat's bank leg, per settlement ledger and in the rows' direction
    -- (fitsBankLeg, src/lib/transactions/voucher-bank-leg.ts). The verifikat
    -- row lock above serialises two links to it.
    SELECT leg.* INTO v_leg
    FROM (
      SELECT legs.ledger, legs.amount, legs.booked, legs.held,
             legs.booked - legs.held AS remaining
      FROM (
        SELECT batch.ledger, batch.amount,
          -- What the verifikat books on the ledger in the rows' direction, in
          -- the rows' currency (foreign link: a foreign line's amount_in_currency,
          -- every line on the ledger states one by the check above).
          COALESCE((
            SELECT SUM(CASE WHEN batch.amount > 0
                            THEN GREATEST(lx.amount, 0)
                            ELSE LEAST(lx.amount, 0) END)
            FROM (
              SELECT CASE WHEN v_currency = 'SEK' THEN l.debit_amount - l.credit_amount
                        WHEN l.debit_amount > 0 THEN ABS(l.amount_in_currency)
                        WHEN l.credit_amount > 0 THEN -ABS(l.amount_in_currency)
                        ELSE 0 END AS amount
              FROM public.journal_entry_lines l
              WHERE l.journal_entry_id = p_existing_journal_entry_id
                AND l.account_number = batch.ledger
            ) lx
          ), 0) AS booked,
          -- What other rows already hold of it, in that direction.
          COALESCE((
            SELECT SUM(h.amount)
            FROM (
              -- A pointer holds the whole row.
              SELECT t.amount, t.cash_account_id
              FROM public.transactions t
              WHERE t.company_id = p_company_id
                AND t.journal_entry_id = p_existing_journal_entry_id
                AND NOT (t.id = ANY(p_tx_ids))
                AND COALESCE(t.currency, 'SEK') = v_currency
              UNION ALL
              -- A bank_line slice holds its allocated amount, unless its row
              -- is already counted by its pointer.
              SELECT x.allocated_amount, t.cash_account_id
              FROM public.transaction_voucher_links x
              JOIN public.transactions t ON t.id = x.transaction_id
              WHERE x.company_id = p_company_id
                AND x.journal_entry_id = p_existing_journal_entry_id
                AND x.role = 'bank_line'
                AND NOT (x.transaction_id = ANY(p_tx_ids))
                AND t.journal_entry_id IS DISTINCT FROM p_existing_journal_entry_id
                AND COALESCE(t.currency, 'SEK') = v_currency
            ) h
            WHERE sign(h.amount) = sign(batch.amount)
              AND (h.cash_account_id IS NULL OR h.cash_account_id = batch.cash_account_id)
          ), 0) AS held
        FROM (
          -- The rows per settlement ledger, and that ledger's cash account
          -- (UNIQUE (company_id, ledger_account)).
          SELECT g.ledger, g.amount,
                 (SELECT ca.id FROM public.cash_accounts ca
                   WHERE ca.company_id = p_company_id
                     AND ca.ledger_account = g.ledger) AS cash_account_id
          FROM (
            SELECT c->>'settlement_account' AS ledger,
                   SUM((c->>'amount')::numeric) AS amount
            FROM jsonb_array_elements(v_bank_context) c
            GROUP BY c->>'settlement_account'
          ) g
        ) batch
      ) legs
    ) leg
    -- Fits: nothing held in the direction (the first rows link, the sum
    -- check above decides), nothing booked in it (the bank-anchor guard
    -- refuses that by its own code), or within the room plus 0.011.
    WHERE ABS(leg.held) >= 0.005
      AND ABS(leg.booked) >= 0.005
      AND CASE WHEN leg.amount > 0
               THEN leg.amount > leg.remaining + 0.011
               ELSE leg.amount < leg.remaining - 0.011 END
    ORDER BY leg.ledger
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object('ok', false, 'code', 'VOUCHER_BANK_LEG_CONSUMED',
        'details', jsonb_build_object(
          'journal_entry_id', p_existing_journal_entry_id,
          'voucher_series', v_voucher.voucher_series,
          'voucher_number', v_voucher.voucher_number,
          'account', v_leg.ledger,
          'tx_sum', v_leg.amount,
          'booked', v_leg.booked,
          'held', v_leg.held,
          'remaining', v_leg.remaining));
    END IF;

    FOR v_tx IN
      SELECT * FROM public.transactions
      WHERE id = ANY(p_tx_ids) AND company_id = p_company_id
      ORDER BY id
    LOOP
      INSERT INTO public.transaction_voucher_links
        (user_id, company_id, transaction_id, journal_entry_id, allocated_amount, role,
         link_basis, link_evidence)
      VALUES
        (v_caller, p_company_id, v_tx.id, p_existing_journal_entry_id, v_tx.amount, 'bank_line',
         public.resolve_link_basis('user_confirmed', p_actor_type), NULL);
    END LOOP;

    -- foreign link: in the rows' currency, as measured above.
    IF EXISTS (
      SELECT 1 FROM (
        SELECT c->>'settlement_account' AS ledger, SUM((c->>'amount')::numeric) AS amount
        FROM jsonb_array_elements(v_bank_context) c
        GROUP BY c->>'settlement_account'
      ) bank_totals
      WHERE ABS(bank_totals.amount - COALESCE((
        SELECT SUM(CASE WHEN v_currency = 'SEK' THEN l.debit_amount - l.credit_amount
                            WHEN l.debit_amount > 0 THEN ABS(l.amount_in_currency)
                            WHEN l.credit_amount > 0 THEN -ABS(l.amount_in_currency)
                            ELSE 0 END)
        FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = p_existing_journal_entry_id
          AND l.account_number = bank_totals.ledger
      ), 0)) > 0.005
    ) THEN
      RAISE EXCEPTION 'BANK_BOOKING_SETTLEMENT_CHANGED' USING ERRCODE = 'PT409';
    END IF;

    -- PH 194: a link records reconciliation_method 'manual' on every row, so
    -- koppla-bort can undo it; a row put back on the verifikat booked from
    -- it restores that booking and records no method (writeBankLink's rule).
    IF v_tx_count = 1 THEN
      UPDATE public.transactions
      SET journal_entry_id = p_existing_journal_entry_id,
          reconciliation_method = CASE
            WHEN v_voucher.source_type = 'bank_transaction' AND v_voucher.source_id = p_tx_ids[1] THEN NULL
            ELSE 'manual' END,
          is_business = TRUE,
          link_basis = public.resolve_link_basis('user_confirmed', p_actor_type),
          link_evidence = NULL,
          updated_at = v_now
      WHERE id = p_tx_ids[1];
    ELSE
      UPDATE public.transactions
      SET is_business = TRUE,
          reconciliation_method = CASE
            WHEN v_voucher.source_type = 'bank_transaction' AND v_voucher.source_id = id THEN NULL
            ELSE 'manual' END,
          updated_at = v_now
      WHERE id = ANY(p_tx_ids);
    END IF;

    v_target_je := p_existing_journal_entry_id;
    v_voucher_series := v_voucher.voucher_series;
    v_voucher_number := v_voucher.voucher_number;

  ELSE
    v_entry_description := p_new_entry->>'description';
    IF v_entry_description IS NULL OR LENGTH(TRIM(v_entry_description)) = 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_MISSING_DESCRIPTION');
    END IF;

    IF jsonb_typeof(p_new_entry->'lines') IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_new_entry->'lines') < 2 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_NO_LINES');
    END IF;

    WITH submitted AS (
      SELECT DISTINCT value->>'account_number' AS acct
      FROM jsonb_array_elements(p_new_entry->'lines')
    )
    SELECT array_agg(s.acct ORDER BY s.acct) INTO v_invalid_accounts
    FROM submitted s
    WHERE NOT EXISTS (
      SELECT 1 FROM public.chart_of_accounts coa
      WHERE coa.account_number = s.acct
        AND coa.company_id = p_company_id
        AND coa.is_active = true
    );
    IF v_invalid_accounts IS NOT NULL AND array_length(v_invalid_accounts, 1) > 0 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_INVALID_ACCOUNT',
        'details', jsonb_build_object('invalid_accounts', v_invalid_accounts));
    END IF;

    FOR v_line IN SELECT * FROM jsonb_array_elements(p_new_entry->'lines')
    LOOP
      v_line_account := v_line->>'account_number';
      v_line_debit := COALESCE((v_line->>'debit_amount')::numeric, 0);
      v_line_credit := COALESCE((v_line->>'credit_amount')::numeric, 0);
      IF v_line_debit < 0 OR v_line_credit < 0 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_NEGATIVE_LINE',
          'details', jsonb_build_object('account', v_line_account));
      END IF;
      IF v_line_debit > 0 AND v_line_credit > 0 THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_BOTH_SIDES_NONZERO',
          'details', jsonb_build_object('account', v_line_account));
      END IF;
      IF v_line ? 'dimensions'
         AND jsonb_typeof(v_line->'dimensions') IS DISTINCT FROM 'object' THEN
        RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_INVALID_DIMENSIONS',
          'details', jsonb_build_object('account', v_line_account));
      END IF;
      v_lines_total_debit := v_lines_total_debit + v_line_debit;
      v_lines_total_credit := v_lines_total_credit + v_line_credit;
      IF v_line_account = ANY(v_bank_ledgers)
         OR (v_bank_ledger_in_19xx
           AND length(v_line_account) = 4 AND v_line_account BETWEEN '1900' AND '1999') THEN
        v_lines_bank_net := v_lines_bank_net + v_line_debit - v_line_credit;
      END IF;
    END LOOP;

    IF ABS(v_lines_total_debit - v_lines_total_credit) > 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_UNBALANCED',
        'details', jsonb_build_object(
          'debit_sum', v_lines_total_debit, 'credit_sum', v_lines_total_credit));
    END IF;

    IF ABS(v_lines_bank_net - v_total_amount) > 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_AMOUNT_MISMATCH',
        'details', jsonb_build_object(
          'tx_sum', v_total_amount,
          'lines_bank_net', v_lines_bank_net));
    END IF;

    SELECT id, is_closed, locked_at INTO v_fiscal_period_id, v_period_is_closed, v_period_locked_at
    FROM public.fiscal_periods
    WHERE company_id = p_company_id AND v_tx_date BETWEEN period_start AND period_end
    ORDER BY period_start DESC LIMIT 1;

    IF v_fiscal_period_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_NO_FISCAL_PERIOD',
        'details', jsonb_build_object('tx_date', v_tx_date));
    END IF;

    IF v_period_is_closed OR v_period_locked_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'BULK_BOOK_PERIOD_LOCKED',
        'details', jsonb_build_object('fiscal_period_id', v_fiscal_period_id));
    END IF;

    v_journal_entry_id := gen_random_uuid();

    INSERT INTO public.journal_entries
      (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
       entry_date, description, source_type, status, bank_booking_context)
    VALUES
      (v_journal_entry_id, v_caller, p_company_id, v_fiscal_period_id, 0, v_voucher_series,
       v_tx_date, v_entry_description, 'manual', 'draft', v_bank_context);

    -- The posting port's events: bank.categorized,
    -- one per bank line. Linked to the draft
    -- before commit_journal_entry draws its number (20261018210000).
    PERFORM public.link_business_events_to_draft(
      p_company_id, v_journal_entry_id, p_event_ids, 'produced', p_event_mode);

    v_sort_order := 0;
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_new_entry->'lines')
    LOOP
      v_line_account := v_line->>'account_number';
      v_line_debit := COALESCE((v_line->>'debit_amount')::numeric, 0);
      v_line_credit := COALESCE((v_line->>'credit_amount')::numeric, 0);
      v_line_currency := COALESCE(v_line->>'currency', 'SEK');

      -- Bag normalization as before (DimensionsBagSchema parity). PR9: the
      -- generated mirrors derive from the stored bag: no explicit columns.
      SELECT COALESCE(jsonb_object_agg(d.key, btrim(d.value)), '{}'::jsonb)
        INTO v_line_dims
      FROM jsonb_each_text(COALESCE(v_line->'dimensions', '{}'::jsonb)) AS d
      WHERE d.key ~ '^[1-9][0-9]*$' AND btrim(d.value) <> '';

      INSERT INTO public.journal_entry_lines
        (journal_entry_id, account_number, debit_amount, credit_amount, currency,
         sort_order, line_description, dimensions)
      VALUES
        (v_journal_entry_id, v_line_account, v_line_debit, v_line_credit, v_line_currency,
         COALESCE((v_line->>'sort_order')::int, v_sort_order),
         v_line->>'line_description',
         v_line_dims);

      v_sort_order := v_sort_order + 1;
    END LOOP;

    IF EXISTS (
      SELECT 1 FROM (
        SELECT c->>'settlement_account' AS ledger, SUM((c->>'amount')::numeric) AS amount
        FROM jsonb_array_elements(v_bank_context) c
        GROUP BY c->>'settlement_account'
      ) bank_totals
      WHERE ABS(bank_totals.amount - COALESCE((
        SELECT SUM(l.debit_amount - l.credit_amount)
        FROM public.journal_entry_lines l
        WHERE l.journal_entry_id = v_journal_entry_id
          AND l.account_number = bank_totals.ledger
      ), 0)) > 0.005
    ) THEN
      RAISE EXCEPTION 'BANK_BOOKING_SETTLEMENT_CHANGED' USING ERRCODE = 'PT409';
    END IF;

    SELECT voucher_number INTO v_voucher_number
    FROM public.commit_journal_entry(
      p_company_id, v_journal_entry_id, p_commit_method, NULL, p_actor_type, p_actor_label);

    FOR v_tx IN
      SELECT * FROM public.transactions
      WHERE id = ANY(p_tx_ids) AND company_id = p_company_id
      ORDER BY id
    LOOP
      INSERT INTO public.transaction_voucher_links
        (user_id, company_id, transaction_id, journal_entry_id, allocated_amount, role,
         link_basis, link_evidence)
      VALUES
        (v_caller, p_company_id, v_tx.id, v_journal_entry_id, v_tx.amount, 'bank_line',
         public.resolve_link_basis('user_created', p_actor_type), NULL);
    END LOOP;

    IF v_tx_count = 1 THEN
      UPDATE public.transactions
      SET journal_entry_id = v_journal_entry_id,
          is_business = TRUE,
          link_basis = public.resolve_link_basis('user_created', p_actor_type),
          link_evidence = NULL,
          updated_at = v_now
      WHERE id = p_tx_ids[1];
    ELSE
      UPDATE public.transactions
      SET is_business = TRUE, updated_at = v_now
      WHERE id = ANY(p_tx_ids);
    END IF;

    v_target_je := v_journal_entry_id;
  END IF;

  WITH linked AS (
    UPDATE public.document_attachments AS d
    SET journal_entry_id = v_target_je,
        link_basis = public.resolve_link_basis('system_derived', p_actor_type),
        link_evidence = jsonb_build_object('rule_id', 'bank_row_document_pin'),
        updated_at = v_now
    FROM public.transactions AS t
    WHERE t.id = ANY(p_tx_ids)
      AND t.company_id = p_company_id
      AND t.document_id = d.id
      AND d.company_id = p_company_id
      AND d.journal_entry_id IS NULL
    RETURNING d.id
  )
  SELECT COUNT(*)::int INTO v_docs_linked FROM linked;

  RETURN jsonb_build_object(
    'ok', true,
    'mode', CASE WHEN p_existing_journal_entry_id IS NOT NULL THEN 'link_existing' ELSE 'create_new' END,
    'journal_entry_id', v_target_je,
    'voucher_series', v_voucher_series,
    'voucher_number', v_voucher_number,
    'linked_tx_count', v_tx_count,
    'tx_sum', v_total_amount,
    'docs_linked', v_docs_linked
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.bulk_book_transactions(uuid[], uuid, jsonb, uuid, uuid, text, text, text, uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_book_transactions(uuid[], uuid, jsonb, uuid, uuid, text, text, text, uuid[], text) TO authenticated, service_role;

COMMENT ON FUNCTION public.bulk_book_transactions(uuid[], uuid, jsonb, uuid, uuid, text, text, text, uuid[], text) IS
  'Bulk-book N SEK bank transactions sharing the same date into a single combined verifikat (samlingsverifikation per BFL 5 kap 6§). Mixed-currency selections are refused with BULK_BOOK_MIXED_CURRENCY (one redovisningsvaluta per BFL 4 kap 6§) and a new samlingsverifikat over homogeneous non-SEK selections with BULK_BOOK_FOREIGN_CURRENCY (the ledger columns are always kronor and this RPC has no exchange rate). Dimensions PR9: lines write the dimensions bag only: cost_center/project are GENERATED columns derived from keys 1/6. p_user_id is honored only for service_role callers (pending-operations commit path). p_commit_method, p_actor_type and p_actor_label are handed to commit_journal_entry, which stamps them on the verifikat and its audit_log COMMIT row (20261011140000). p_event_ids (the posting port''s bank.categorized events, one per bank line) are linked to a new samlingsverifikat before its number is drawn; p_event_mode strict makes a refused link fail the booking, anything else logs it (20261018210100). A link to a posted verifikat refuses rows that do not fit in what other bank rows leave of its bank leg (VOUCHER_BANK_LEG_CONSUMED) and records reconciliation_method manual on every linked row, except a row put back on the verifikat booked from it (20261021001900). A link of rows in one other currency is measured in that currency: every line of the verifikat on their settlement ledgers must state currency and amount_in_currency (BULK_BOOK_VOUCHER_NO_FOREIGN_AMOUNT otherwise), those amounts must net to the rows'' sum per ledger (BULK_BOOK_AMOUNT_MISMATCH), a row with more than two decimals is refused (BULK_BOOK_TX_AMOUNT_DECIMALS: its link slice, allocated_amount, holds two), and the bank-leg room is counted in it (20261210003000).';

NOTIFY pgrst, 'reload schema';
