-- A line booked in kronor on a foreign-currency bank account counts in the
-- account's currency once the account's own bank row books its verifikat.
--
-- An own transfer between a SEK account and a currency account is booked from
-- the SEK row: by category with account_override on the currency account's
-- ledger, then the currency row linked to the same verifikat (the way the API
-- documents), or with lines typed in the booking dialog. The line on the
-- currency account is built from the SEK row, so it carries kronor and no
-- amount in the account's currency: the engine stamps that figure only on the
-- line of a row the booking declares (withBankLegCurrency in
-- lib/bookkeeping/bank-booking-context.ts). get_bank_reconciliation_facts
-- counted the line as one it cannot express in the currency, so the currency
-- account answered gl_lines_missing_currency_amount for every window that
-- held it, also after its own row was linked to the verifikat.
--
-- The linked row is that figure. A bank line's amount in the currency is the
-- bank's, whatever kronor the line carries: the rule the engine stamps at
-- posting. A row linked after posting cannot stamp the posted line (BFL 5 kap
-- 5 §), and a figure copied from a row nobody linked would be a guess, so the
-- reader takes it through the link, and it goes when the link is undone:
--
-- 1. account_line_amounts_from_bank_rows: the lines on an account that state
--    no amount in its currency, each with the amount of the one bank row of
--    the account, in that currency, that books its verifikat (bank_row_anchors)
--    on the line's side, where the line is the verifikat's only line on the
--    account on that side. A row booked by several verifikat, two rows on one
--    side, two lines on one side, a line that names another currency, and a
--    row whose kronor are unknown or too far from the line's to be the same
--    movement (fx_deviation_too_large) give no amount: the line stays
--    unconvertible.
-- 2. get_bank_reconciliation_facts, restated from 20261123171347 (its newest
--    definition) with one block added to its foreign read of the ledger: when
--    lines are left without an amount in the currency, the ones the helper
--    reads move from the unconvertible count into the movement. Over the rows
--    of the read's scope (the cash account, and its unassigned rows when it
--    claims them; an unscoped read takes the cash accounts kept on the
--    account, where its bank side pools every row in the currency).
-- 3. account_currency_balance, restated from 20261123171347 with the same
--    block, over the rows the status reads for the account (its cash
--    accounts', and the unassigned ones when it is the primary account), so
--    the balance in the currency and the next year's IB
--    (account_ib_in_currency) read the line as the status does.
--
-- The helper runs only when a line is left without an amount, so a SEK
-- account, and a foreign one whose lines all state it, read what they read
-- before. No posted line is changed.
--
-- pg-test: tests/pg/bank-reconciliation-facts.pg.test.ts

CREATE OR REPLACE FUNCTION public.account_line_amounts_from_bank_rows(
  p_company_id uuid,
  p_account_number text,
  p_currency text,
  p_cash_account_id uuid,
  p_include_unassigned boolean
)
 RETURNS TABLE (line_id uuid, amount numeric)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  WITH scope AS (
    -- The cash accounts whose rows count: the one asked for, else every one
    -- kept on the account. Resolved first, so the rows are read by
    -- (company_id, cash_account_id).
    SELECT ca.id
    FROM public.cash_accounts ca
    WHERE ca.company_id = p_company_id
      AND CASE
            WHEN p_cash_account_id IS NOT NULL THEN ca.id = p_cash_account_id
            ELSE ca.ledger_account = p_account_number
          END
  ),
  booked AS (
    -- Their rows in the currency that one live verifikat books: by its
    -- pointer, a bank_line link, a payment, or the standing correction of a
    -- reversed one (bank_row_anchors). A row several verifikat book holds a
    -- share of each that only kronor say, so it gives none of them its amount.
    -- An ignored row is out of the bank side, so out of here.
    SELECT t.amount,
           -- The row's kronor: resolveSekAmountOrNull (lib/bookkeeping/currency-utils.ts), restated.
           CASE
             WHEN t.amount_sek IS NOT NULL THEN t.amount_sek
             WHEN t.exchange_rate > 0 THEN t.amount * t.exchange_rate
           END AS kronor,
           (array_agg(DISTINCT a.journal_entry_id))[1] AS journal_entry_id
    FROM public.transactions t
    JOIN public.bank_row_anchors a
      ON a.company_id = t.company_id AND a.transaction_id = t.id
    WHERE p_currency IS DISTINCT FROM 'SEK'
      AND t.company_id = p_company_id
      AND t.currency = p_currency
      AND NOT t.is_ignored
      AND t.amount <> 0
      AND (
        t.cash_account_id IN (SELECT s.id FROM scope s)
        OR (p_include_unassigned AND t.cash_account_id IS NULL)
      )
    GROUP BY t.id, t.amount, t.amount_sek, t.exchange_rate
    HAVING count(DISTINCT a.journal_entry_id) = 1
  ),
  sides AS (
    -- Per verifikat and side (a deposit is booked in debet, a withdrawal in
    -- kredit): the rows it books there.
    SELECT b.journal_entry_id,
           b.amount > 0 AS debit,
           count(*) AS row_count,
           sum(b.amount) AS amount,
           sum(abs(b.kronor)) AS kronor
    FROM booked b
    GROUP BY b.journal_entry_id, b.amount > 0
  ),
  lines AS (
    SELECT l.id,
           l.journal_entry_id,
           l.currency,
           l.amount_in_currency,
           coalesce(l.debit_amount, 0) > 0 AS debit,
           abs(coalesce(l.debit_amount, 0) - coalesce(l.credit_amount, 0)) AS kronor,
           count(*) OVER (PARTITION BY l.journal_entry_id, coalesce(l.debit_amount, 0) > 0) AS line_count
    FROM public.journal_entry_lines l
    WHERE l.journal_entry_id IN (SELECT s.journal_entry_id FROM sides s)
      AND l.account_number = p_account_number
      AND (coalesce(l.debit_amount, 0) > 0 OR coalesce(l.credit_amount, 0) > 0)
  )
  -- The row's amount, signed as the line books it: the sides are the signs.
  SELECT l.id, s.amount
  FROM lines l
  JOIN sides s
    ON s.journal_entry_id = l.journal_entry_id AND s.debit = l.debit
  -- One row and one line on the side: where withBankLegCurrency stamps.
  WHERE s.row_count = 1
    AND l.line_count = 1
    -- The line states no amount in the currency and names no other one.
    AND coalesce(l.currency, 'SEK') IN ('SEK', p_currency)
    AND (l.amount_in_currency IS NULL OR l.amount_in_currency = 'NaN'::numeric)
    -- The row is the line's movement at another rate, not a share of it or
    -- another movement (fxDeviationTooLarge, lib/bookkeeping/fx-settlement.ts).
    -- A row with no kronor cannot be measured against the line: it reads nothing.
    AND s.kronor IS NOT NULL
    AND NOT public.fx_deviation_too_large(s.kronor, l.kronor);
$function$;

REVOKE ALL ON FUNCTION public.account_line_amounts_from_bank_rows(uuid, text, text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.account_line_amounts_from_bank_rows(uuid, text, text, uuid, boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.account_line_amounts_from_bank_rows(uuid, text, text, uuid, boolean) IS
  'The lines on an account that state no amount in a foreign currency, with the amount of the one bank row of the account in that currency that books their verifikat (bank_row_anchors) on the line''s side, where the line is the verifikat''s only line on the account on that side and the row''s kronor are known and not too far from the line''s (fx_deviation_too_large). The rows: the cash account''s when p_cash_account_id is given, else the rows of the cash accounts kept on the account, and rows with no cash account when p_include_unassigned. Nothing for SEK.';

CREATE OR REPLACE FUNCTION public.account_currency_balance(p_company_id uuid, p_account_number text, p_currency text, p_through date)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
  v_floor date;
  v_ib_entries uuid[];
  v_movement numeric;
  v_unconvertible bigint;
  v_claims_unassigned boolean;
BEGIN
  -- The floor every balance starts at: the latest IB through the day.
  SELECT f.floor_date, f.entry_ids INTO v_floor, v_ib_entries
  FROM public.account_ib_floor(p_company_id, p_account_number, p_through) f;

  -- The posted and reversed lines from the floor on, the set a balance sums,
  -- less the IB's own: each in the currency (ledgerLineAmountIn, restated).
  SELECT
    coalesce(sum(x.amount), 0),
    count(*) FILTER (WHERE x.amount IS NULL)
  INTO v_movement, v_unconvertible
  FROM (
    SELECT CASE
             WHEN p_currency = 'SEK' THEN coalesce(l.debit_amount, 0) - coalesce(l.credit_amount, 0)
             WHEN l.currency IS DISTINCT FROM p_currency
                  OR l.amount_in_currency IS NULL
                  OR l.amount_in_currency = 'NaN'::numeric THEN NULL
             WHEN coalesce(l.debit_amount, 0) > 0 THEN abs(l.amount_in_currency)
             WHEN coalesce(l.credit_amount, 0) > 0 THEN -abs(l.amount_in_currency)
             ELSE 0
           END AS amount
    FROM public.journal_entries e
    JOIN public.journal_entry_lines l
      ON l.journal_entry_id = e.id AND l.account_number = p_account_number
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
      AND e.entry_date >= coalesce(v_floor, '-infinity'::date)
      AND e.entry_date <= coalesce(p_through, 'infinity'::date)
      AND NOT coalesce(e.id = ANY (v_ib_entries), false)
  ) x;

  -- A line it cannot express that the bank row booking its verifikat says
  -- (account_line_amounts_from_bank_rows): read only when such a line is
  -- there. The rows are the ones the status reads for the account: those of
  -- the cash accounts kept on it, and the unassigned ones when it is the
  -- primary account (toScope, lib/reconciliation/cash-account-scope.ts).
  IF p_currency IS DISTINCT FROM 'SEK' AND v_unconvertible > 0 THEN
    v_claims_unassigned := EXISTS (
      SELECT 1 FROM public.cash_accounts ca
      WHERE ca.company_id = p_company_id AND ca.ledger_account = p_account_number AND ca.is_primary
    );
    SELECT v_movement + coalesce(sum(b.amount), 0), v_unconvertible - count(*)
    INTO v_movement, v_unconvertible
    FROM public.account_line_amounts_from_bank_rows(p_company_id, p_account_number, p_currency, NULL, v_claims_unassigned) b
    JOIN public.journal_entry_lines l ON l.id = b.line_id
    JOIN public.journal_entries e ON e.id = l.journal_entry_id
    WHERE e.company_id = p_company_id
      AND e.status IN ('posted', 'reversed')
      AND e.entry_date >= coalesce(v_floor, '-infinity'::date)
      AND e.entry_date <= coalesce(p_through, 'infinity'::date)
      AND NOT coalesce(e.id = ANY (v_ib_entries), false);
  END IF;

  IF v_unconvertible > 0 THEN
    RETURN NULL;
  END IF;
  IF v_floor IS NULL THEN
    RETURN v_movement;
  END IF;
  -- NULL for the IB is NULL here.
  RETURN public.account_ib_in_currency(p_company_id, p_account_number, p_currency, v_floor) + v_movement;
END;
$function$;

REVOKE ALL ON FUNCTION public.account_currency_balance(uuid, text, text, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.account_currency_balance(uuid, text, text, date) TO authenticated, service_role;

COMMENT ON FUNCTION public.account_currency_balance(uuid, text, text, date) IS
  'What stands on an account at the end of a day, in a currency: its latest ingående balans (account_ib_floor) in that currency (account_ib_in_currency) plus the posted and reversed lines after it, each read as ledgerLineAmountIn reads it, and a line that states no amount in the currency as the bank row that books its verifikat says (account_line_amounts_from_bank_rows). NULL when the answer needs an amount in the currency that neither a line nor such a row carries.';

CREATE OR REPLACE FUNCTION public.get_bank_reconciliation_facts(p_company_id uuid, p_account_number text, p_currency text, p_cash_account_id uuid, p_include_unassigned boolean, p_date_from date, p_date_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
  v_hi date := coalesce(p_date_to, 'infinity'::date);
  v_read_lo date := coalesce(p_date_from, '-infinity'::date);
  v_sek boolean := p_currency = 'SEK';
  -- ledger_account_days sums the lines' kronor: a foreign account counts its
  -- lines in its own currency, which only the line level can answer.
  v_indexed boolean := v_sek AND public.ledger_account_days_ready(p_company_id);
  v_ib_floor date;
  v_from date;
  v_lo date;
  v_gl jsonb;
  v_movement numeric;
  v_opening numeric;
  v_correction numeric;
  v_unconvertible bigint;
  v_bank jsonb;
  v_cash_accounts integer;
  v_candidates jsonb;
  v_candidate_entries uuid[];
  v_entry_amounts jsonb;
  v_saldo jsonb;
  v_balance numeric;
  v_balance_at timestamptz;
  v_balance_date date;
BEGIN
  -- The opening-balance floor (issue #751), when it lies inside the window.
  -- Both sides of the comparison start there: everything before it is history
  -- the IB restates.
  SELECT f.floor_date INTO v_ib_floor
  FROM public.account_ib_floor(p_company_id, p_account_number, p_date_to) f;
  IF v_ib_floor < v_read_lo THEN
    v_ib_floor := NULL;
  END IF;

  v_from := CASE
    WHEN p_date_from IS NOT NULL AND v_ib_floor IS NOT NULL THEN greatest(p_date_from, v_ib_floor)
    ELSE coalesce(p_date_from, v_ib_floor)
  END;
  v_lo := coalesce(v_from, '-infinity'::date);

  IF v_indexed THEN
    -- The account's verifikat in ledger_account_entries (posted and
    -- reversed, every date: a row's anchor can lie outside the window) and
    -- one pass over the company's bank rows answer the bank side and the
    -- verifikat that can be ledger-only (bank_account_candidate_entries'
    -- narrowing, on the rows already read); the day sums answer the ledger.
    WITH periods AS MATERIALIZED (
      SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id
    ),
    entries AS MATERIALIZED (
      SELECT a.journal_entry_id AS id, a.entry_date
      FROM public.ledger_account_entries a
      WHERE a.company_id = p_company_id
        AND a.fiscal_period_id IN (SELECT p.id FROM periods p)
        AND a.account_number = p_account_number
    ),
    company_tx AS MATERIALIZED (
      SELECT t.id, t.date, t.amount, t.journal_entry_id, t.is_ignored, t.currency, t.cash_account_id,
             ca.ledger_account
      FROM public.transactions t
      LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
      WHERE t.company_id = p_company_id
    ),
    links AS MATERIALIZED (
      SELECT l.transaction_id, l.journal_entry_id
      FROM public.transaction_voucher_links l
      WHERE l.company_id = p_company_id
    ),
    unbooked AS MATERIALIZED (
      SELECT u.id
      FROM public.unbooked_bank_rows u
      WHERE u.company_id = p_company_id
    ),
    tx AS (
      SELECT t.*
      FROM company_tx t
      WHERE t.currency = p_currency
        AND (
          p_cash_account_id IS NULL
          OR t.cash_account_id = p_cash_account_id
          OR (p_include_unassigned AND t.cash_account_id IS NULL)
        )
    ),
    -- A linked row's anchor: the latest of the verifikat it is linked to and
    -- the one it points at, among those with a line on the account, for every
    -- row in one join.
    link_anchor AS (
      SELECT u.transaction_id, max(x.entry_date) AS entry_date
      FROM (
        SELECT k.transaction_id, k.journal_entry_id FROM links k
        UNION ALL
        SELECT t.id, t.journal_entry_id FROM tx t WHERE t.journal_entry_id IS NOT NULL
      ) u
      JOIN entries x ON x.id = u.journal_entry_id
      GROUP BY u.transaction_id
    ),
    counted AS (
      SELECT tx.date, tx.amount, tx.is_ignored,
             ub.id IS NULL AS linked,
             CASE WHEN ub.id IS NULL THEN coalesce(la.entry_date, tx.date) ELSE tx.date END AS anchor_date
      FROM tx
      LEFT JOIN unbooked ub ON ub.id = tx.id
      LEFT JOIN link_anchor la ON la.transaction_id = tx.id
    ),
    legacy AS MATERIALIZED (
      SELECT NOT EXISTS (
        SELECT 1
        FROM public.cash_accounts pca
        WHERE pca.company_id = p_company_id
          AND pca.is_primary
          AND pca.ledger_account <> p_account_number
      ) AS legacy_null_ok
    ),
    settled_here AS (
      SELECT t.journal_entry_id AS id
      FROM company_tx t
      WHERE t.journal_entry_id IS NOT NULL
        AND (
          t.ledger_account = p_account_number
          OR (t.ledger_account IS NULL AND (SELECT g.legacy_null_ok FROM legacy g))
        )
    )
    SELECT
      (
        -- The posted and reversed lines on the account, the set the
        -- balansräkning sums; the IB and the storno/rättelse verifikat among
        -- them (journal_entries_adjustment_idx) read line by line.
        SELECT jsonb_build_object(
          'balance', (
            SELECT coalesce(sum(d.debit - d.credit), 0)
            FROM public.ledger_account_days d
            WHERE d.company_id = p_company_id
              AND d.fiscal_period_id IN (SELECT p.id FROM periods p)
              AND d.account_number = p_account_number
              AND d.entry_date >= v_lo
              AND d.entry_date <= v_hi
          ),
          'opening_balance', coalesce(sum(x.amount)
            FILTER (WHERE x.source_type = 'opening_balance' AND x.status = 'posted' AND x.entry_date = v_ib_floor), 0),
          'correction_adjustment', coalesce(sum(x.amount)
            FILTER (WHERE x.source_type IN ('storno', 'correction')), 0),
          'unconvertible_line_count', 0
        )
        FROM (
          SELECT e.status, e.source_type, e.entry_date, coalesce(l.debit_amount, 0) - coalesce(l.credit_amount, 0) AS amount
          FROM public.journal_entries e
          JOIN public.journal_entry_lines l
            ON l.journal_entry_id = e.id AND l.account_number = p_account_number
          WHERE e.company_id = p_company_id
            AND e.source_type IN ('opening_balance', 'storno', 'correction')
            AND e.status IN ('posted', 'reversed')
            AND e.entry_date >= v_lo
            AND e.entry_date <= v_hi
        ) x
      ),
      (
        SELECT jsonb_build_object(
          'count', count(*) FILTER (WHERE NOT m.is_ignored),
          'total', coalesce(sum(m.amount) FILTER (WHERE NOT m.is_ignored), 0),
          'inflow', coalesce(sum(greatest(m.amount, 0)) FILTER (WHERE NOT m.is_ignored), 0),
          'outflow', coalesce(sum(least(m.amount, 0)) FILTER (WHERE NOT m.is_ignored), 0),
          'ignored_count', count(*) FILTER (WHERE m.is_ignored),
          'ignored_total', coalesce(sum(m.amount) FILTER (WHERE m.is_ignored), 0),
          'matched_count', count(*) FILTER (WHERE NOT m.is_ignored AND m.linked),
          'unmatched_count', count(*) FILTER (WHERE NOT m.is_ignored AND NOT m.linked),
          'unmatched_total', coalesce(sum(m.amount) FILTER (WHERE NOT m.is_ignored AND NOT m.linked), 0),
          'history_start', (SELECT min(tx.date) FROM tx)
        )
        FROM counted m
        WHERE m.anchor_date >= v_lo AND m.anchor_date <= v_hi
      ),
      (
        -- A superset, like the narrowing's: the lines function drops the
        -- reversed verifikat, the IB and the storno.
        SELECT array_agg(c.id ORDER BY c.id)
        FROM entries c
        WHERE c.entry_date >= v_lo
          AND c.entry_date <= v_hi
          -- A hashed lookup; settled_here holds no NULL, so NOT IN is NOT EXISTS.
          AND c.id NOT IN (SELECT s.id FROM settled_here s)
      )
    INTO v_gl, v_bank, v_candidate_entries;

    SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.entry_date, g.voucher_number, g.line_id), '[]'::jsonb)
      INTO v_candidates
    FROM public.bank_account_candidate_lines(
      p_company_id, p_account_number, v_from, p_date_to, false, coalesce(v_candidate_entries, '{}'::uuid[])
    ) g;
  ELSE
    -- Ledger side over [v_from, p_date_to]: posted and reversed lines on the
    -- account, the set the balansräkning sums, with the IB and the storno and
    -- rättelse activity split out. A foreign account counts its lines in its
    -- own currency (ledgerLineAmountIn in lib/bookkeeping/ledger-line-amount.ts,
    -- restated), so only the line level can answer it.
    --
    -- The IB at the floor is left out of this read: the comparison with the
    -- bank is over the movement after it, so an IB line with no amount in the
    -- currency (year-end, SIE import and set_opening_balances post it in
    -- kronor) is not a line the comparison lacks.
    SELECT
      coalesce(sum(coalesce(x.amount, 0)), 0),
      coalesce(sum(coalesce(x.amount, 0)) FILTER (WHERE x.source_type IN ('storno', 'correction')), 0),
      count(*) FILTER (WHERE x.amount IS NULL)
    INTO v_movement, v_correction, v_unconvertible
    FROM (
      SELECT e.source_type,
             CASE
               WHEN v_sek THEN coalesce(l.debit_amount, 0) - coalesce(l.credit_amount, 0)
               WHEN l.currency IS DISTINCT FROM p_currency
                    OR l.amount_in_currency IS NULL
                    OR l.amount_in_currency = 'NaN'::numeric THEN NULL
               WHEN coalesce(l.debit_amount, 0) > 0 THEN abs(l.amount_in_currency)
               WHEN coalesce(l.credit_amount, 0) > 0 THEN -abs(l.amount_in_currency)
               ELSE 0
             END AS amount
      FROM public.journal_entries e
      JOIN public.journal_entry_lines l
        ON l.journal_entry_id = e.id AND l.account_number = p_account_number
      WHERE e.company_id = p_company_id
        AND e.status IN ('posted', 'reversed')
        AND e.entry_date >= v_lo
        AND e.entry_date <= v_hi
        AND NOT coalesce(e.source_type = 'opening_balance' AND e.status = 'posted' AND e.entry_date = v_ib_floor, false)
    ) x;

    -- A line that states no amount in the currency is the amount of the bank
    -- row of the account that books its verifikat, when one row does
    -- (account_line_amounts_from_bank_rows, over the rows of this read's
    -- scope): the figure the engine stamps on a bank line at posting
    -- (withBankLegCurrency), read through a link made after it. Each such
    -- line is one the read above left without an amount, so it moves from
    -- the unconvertible count into the movement. Read only when one is there.
    IF NOT v_sek AND v_unconvertible > 0 THEN
      SELECT
        v_movement + coalesce(sum(b.amount), 0),
        v_correction + coalesce(sum(b.amount) FILTER (WHERE e.source_type IN ('storno', 'correction')), 0),
        v_unconvertible - count(*)
      INTO v_movement, v_correction, v_unconvertible
      FROM public.account_line_amounts_from_bank_rows(
        p_company_id, p_account_number, p_currency, p_cash_account_id, p_include_unassigned
      ) b
      JOIN public.journal_entry_lines l ON l.id = b.line_id
      JOIN public.journal_entries e ON e.id = l.journal_entry_id
      WHERE e.company_id = p_company_id
        AND e.status IN ('posted', 'reversed')
        AND e.entry_date >= v_lo
        AND e.entry_date <= v_hi
        AND NOT coalesce(e.source_type = 'opening_balance' AND e.status = 'posted' AND e.entry_date = v_ib_floor, false);
    END IF;

    -- What the IB is in the account's currency (account_ib_in_currency), 0
    -- when the window holds none. NULL when nothing says: the caller then
    -- compares the movement and reports no balance.
    v_opening := CASE
      WHEN v_ib_floor IS NULL THEN 0
      ELSE public.account_ib_in_currency(p_company_id, p_account_number, p_currency, v_ib_floor)
    END;
    v_gl := jsonb_build_object(
      'balance', v_movement + coalesce(v_opening, 0),
      'opening_balance', v_opening,
      'correction_adjustment', v_correction,
      'unconvertible_line_count', v_unconvertible
    );

    -- Bank side, the same rule, with the verifikat a row is linked to probed
    -- for a line on the account.
    WITH links AS MATERIALIZED (
      SELECT l.transaction_id, l.journal_entry_id
      FROM public.transaction_voucher_links l
      WHERE l.company_id = p_company_id
    ),
    unbooked AS MATERIALIZED (
      SELECT u.id
      FROM public.unbooked_bank_rows u
      WHERE u.company_id = p_company_id
    ),
    tx AS MATERIALIZED (
      SELECT t.id, t.date, t.amount, t.journal_entry_id, t.is_ignored
      FROM public.transactions t
      WHERE t.company_id = p_company_id
        AND t.currency = p_currency
        AND (
          p_cash_account_id IS NULL
          OR t.cash_account_id = p_cash_account_id
          OR (p_include_unassigned AND t.cash_account_id IS NULL)
        )
    ),
    entries AS MATERIALIZED (
      SELECT e.id, e.entry_date
      FROM public.journal_entries e
      WHERE e.id IN (
          SELECT tx.journal_entry_id FROM tx WHERE tx.journal_entry_id IS NOT NULL
          UNION
          SELECT k.journal_entry_id FROM links k
        )
        AND e.company_id = p_company_id
        AND e.status IN ('posted', 'reversed')
        AND EXISTS (
          SELECT 1 FROM public.journal_entry_lines l
          WHERE l.journal_entry_id = e.id AND l.account_number = p_account_number
        )
    ),
    -- A linked row's anchor: the latest of the verifikat it is linked to and
    -- the one it points at, among those with a line on the account, for every
    -- row in one join.
    link_anchor AS (
      SELECT u.transaction_id, max(x.entry_date) AS entry_date
      FROM (
        SELECT k.transaction_id, k.journal_entry_id FROM links k
        UNION ALL
        SELECT t.id, t.journal_entry_id FROM tx t WHERE t.journal_entry_id IS NOT NULL
      ) u
      JOIN entries x ON x.id = u.journal_entry_id
      GROUP BY u.transaction_id
    ),
    counted AS (
      SELECT tx.date, tx.amount, tx.is_ignored,
             ub.id IS NULL AS linked,
             CASE WHEN ub.id IS NULL THEN coalesce(la.entry_date, tx.date) ELSE tx.date END AS anchor_date
      FROM tx
      LEFT JOIN unbooked ub ON ub.id = tx.id
      LEFT JOIN link_anchor la ON la.transaction_id = tx.id
    )
    SELECT jsonb_build_object(
      'count', count(*) FILTER (WHERE NOT m.is_ignored),
      'total', coalesce(sum(m.amount) FILTER (WHERE NOT m.is_ignored), 0),
      'inflow', coalesce(sum(greatest(m.amount, 0)) FILTER (WHERE NOT m.is_ignored), 0),
      'outflow', coalesce(sum(least(m.amount, 0)) FILTER (WHERE NOT m.is_ignored), 0),
      'ignored_count', count(*) FILTER (WHERE m.is_ignored),
      'ignored_total', coalesce(sum(m.amount) FILTER (WHERE m.is_ignored), 0),
      'matched_count', count(*) FILTER (WHERE NOT m.is_ignored AND m.linked),
      'unmatched_count', count(*) FILTER (WHERE NOT m.is_ignored AND NOT m.linked),
      'unmatched_total', coalesce(sum(m.amount) FILTER (WHERE NOT m.is_ignored AND NOT m.linked), 0),
      'history_start', (SELECT min(tx.date) FROM tx)
    ) INTO v_bank
    FROM counted m
    WHERE m.anchor_date >= v_lo AND m.anchor_date <= v_hi;

    -- The ledger-only verifikat on the account over the floored window: the
    -- candidate RPC's own answer, so "unmatched" has one definition.
    SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.entry_date, g.voucher_number, g.line_id), '[]'::jsonb)
      INTO v_candidates
    FROM public.get_account_gl_lines_for_matching(
      p_company_id, p_account_number, v_from, p_date_to, false
    ) g;
  END IF;

  -- Rows read on their own date across several cash accounts: only an
  -- unscoped call can pool them (#1290); the caller logs it.
  IF p_cash_account_id IS NULL THEN
    SELECT count(DISTINCT t.cash_account_id) INTO v_cash_accounts
    FROM public.transactions t
    WHERE t.company_id = p_company_id
      AND t.currency = p_currency
      AND t.date >= v_read_lo
      AND t.date <= v_hi;
  END IF;

  -- The bank's own saldo ahead of its first row (crm#1221): the balance it
  -- last reported less every non-ignored row from the window's start through
  -- that day. The caller uses it only when the bank's history starts inside
  -- the window.
  IF p_cash_account_id IS NOT NULL THEN
    SELECT ca.balance, ca.balance_updated_at INTO v_balance, v_balance_at
    FROM public.cash_accounts ca
    WHERE ca.company_id = p_company_id AND ca.id = p_cash_account_id;
    IF FOUND THEN
      v_balance_date := (v_balance_at AT TIME ZONE 'Europe/Stockholm')::date;
      v_saldo := jsonb_build_object(
        'balance', v_balance,
        'balance_updated_at', v_balance_at,
        'balance_date', v_balance_date,
        'rows_total', CASE WHEN v_balance_date IS NULL THEN NULL ELSE (
          SELECT coalesce(sum(t.amount), 0)
          FROM public.transactions t
          WHERE t.company_id = p_company_id
            AND t.currency = p_currency
            AND (t.cash_account_id = p_cash_account_id
                 OR (p_include_unassigned AND t.cash_account_id IS NULL))
            AND NOT t.is_ignored
            AND t.date >= v_read_lo
            AND t.date <= v_balance_date
        ) END
      );
    END IF;
  END IF;

  -- A foreign account's candidate lines carry no amount in its currency: the
  -- caller needs each candidate verifikat's own amount from its lines.
  IF NOT v_sek AND jsonb_array_length(v_candidates) > 0 THEN
    SELECT jsonb_object_agg(x.journal_entry_id, x.amount) INTO v_entry_amounts
    FROM (
      SELECT l.journal_entry_id,
             CASE WHEN bool_or(a.amount IS NULL) THEN NULL ELSE sum(a.amount) END AS amount
      FROM public.journal_entry_lines l
      CROSS JOIN LATERAL (
        SELECT CASE
                 WHEN l.currency IS DISTINCT FROM p_currency
                      OR l.amount_in_currency IS NULL
                      OR l.amount_in_currency = 'NaN'::numeric THEN NULL
                 WHEN coalesce(l.debit_amount, 0) > 0 THEN abs(l.amount_in_currency)
                 WHEN coalesce(l.credit_amount, 0) > 0 THEN -abs(l.amount_in_currency)
                 ELSE 0
               END AS amount
      ) a
      WHERE l.account_number = p_account_number
        AND l.journal_entry_id IN (
          SELECT DISTINCT (c ->> 'journal_entry_id')::uuid FROM jsonb_array_elements(v_candidates) c
        )
      GROUP BY l.journal_entry_id
    ) x;
  END IF;

  RETURN jsonb_build_object(
    'ib_floor', v_ib_floor,
    'effective_from', v_from,
    'gl', v_gl,
    'bank', v_bank,
    'read_window_cash_accounts', v_cash_accounts,
    'saldo', v_saldo,
    'candidates', v_candidates,
    'entry_amounts', v_entry_amounts
  );
END;
$function$;

NOTIFY pgrst, 'reload schema';
