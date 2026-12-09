-- The reconciliation of a bank account counts the booked rows of its
-- reconnect twin whose verifikat book them on this account.
--
-- What happened. A bank account reached through a second connection gets a
-- second cash_accounts row: a reconnect twin, the same IBAN and currency
-- (physicalAccountKey in lib/cash-accounts/ledger-slots.ts, normalize_iban in
-- SQL). The rows a connection brought in stay on its row for good once they
-- are booked: guard_cash_transaction_binding refuses to move a booked row to
-- another cash account, and a merge of the twins (heal_cash_account_twins)
-- leaves them where they are. Two cash accounts never share a ledger account,
-- so one of the twins ends up on another one (1931), while the verifikat its
-- rows booked keep their bank line on the account's ledger (1930).
-- get_bank_reconciliation_facts read the bank side of 1930 by the other row's
-- id only. The ledger side counted those verifikat, the bank side not their
-- rows: the difference, and the verifikat counted as missing on the bank,
-- although a bank row books each of them. A month only the twin's rows cover
-- read as a month with no bank rows at all. The listing
-- (get_bank_reconciliation_items) did not show the rows either.
--
-- What changes. One rule, public.bank_account_twin_rows: a row of a twin of
-- the account (another cash account of the company with the same normalized
-- IBAN and the same currency) counts on the account when
--
--   - it is not ignored. A copy of a movement that was set aside is an
--     ignored row (lib/transactions/ignore.ts, channel-twins.ts), and an
--     ignored row is no movement on the bank side, here as for the account's
--     own rows;
--   - a live verifikat books it (bank_row_anchors: its pointer, a bank_line
--     link, a payment, or the standing correction of a reversed one), and
--     every verifikat that books it has a line on this account and none on
--     the twin's own ledger, so the line it books can only be this account's.
--     A row with no verifikat is open work on the twin, and a row booked on
--     the twin's ledger is the twin's;
--   - no row of the account itself (its own rows, and the unassigned ones
--     when it claims them, ignored ones aside) is booked by a verifikat that
--     books the twin row. When a row of the account holds the verifikat,
--     that row is the movement its bank line books here, and the twin's row
--     is the same movement brought in by the other connection: it counts
--     once, on the account's own row. A verifikat that one row of each
--     connection pays in parts reads the same way, since the room on its
--     bank line is not measured here (fitsBankLeg): its twin row stays out,
--     as before this rule, never counted twice. A bank account on three cash
--     accounts or more has two twins: a verifikat that books a row of each
--     of them is one movement or a payment in parts in the same way, and as
--     neither row is the account's own, both stay out;
--   - the account itself holds no open row (open_bank_rows: not booked, not
--     ignored, not private) of the same amount within three days of it. That
--     is the row the booking guard would name as the twin row's possible
--     copy (detectBookedDuplicateTransaction and its
--     SIBLING_DUPLICATE_DATE_WINDOW_DAYS in
--     lib/transactions/booking-duplicate-detection.ts): the same movement
--     brought in by this connection too, or a second payment of the amount,
--     which only a person can tell. The open row is in the account's bank
--     total already, so until it is booked, linked or ignored the twin's row
--     waits and reads as it did before this rule. Nothing is concluded from
--     the date and the amount (bank-balance-distinct-rows): no row is
--     dropped, and once the open row is settled the twin's row counts by the
--     conditions above.
--
-- So the rule never adds a bank movement the account's bank side may hold
-- already. The import stores a movement once per bank account and reads the
-- twin rows as one account (decideIngestRow, sameCashAccount); a copy that
-- got in anyway is an ignored row once it is set aside, a row of the
-- account's own verifikat once it is linked, and open work until then: the
-- rule adds no ignored row, no row whose verifikat the account's own rows
-- hold, no row whose verifikat another twin's row books too (a copy linked
-- while that twin was the account), and no row while its possible copy is
-- open. Two rows that are both booked, by two verifikat, are two movements,
-- on one cash account and on two: the books say so, and the ledger side
-- holds both.
--
-- get_bank_reconciliation_facts adds those rows to its bank side on both of
-- its read paths and to the rows the bank's saldo is taken back by, and
-- treats the verifikat they book as settled on the account, as a row of the
-- account settles its verifikat (the ledger-only candidates). The bank's
-- history starts at the first of them when that is before the account's own
-- first row. get_bank_reconciliation_items lists them with the rows it
-- counts by the same rule. Their ledger side needs no change:
-- bank_account_unlinked_lines already leaves out a verifikat a row of an
-- account it has no line on holds. get_bank_balance_facts, the bank side of
-- the balance check on the same page, scopes its rows as
-- get_bank_reconciliation_facts does, so it takes the same rows: without
-- them the bank's balance before its first row was off by their sum.
--
-- Bodies verbatim from their newest definitions otherwise (facts from
-- 20261129104317, items from 20261129103517, balance facts from
-- 20261112214302); grants restated. No row is written, the twin's own
-- reconciliation reads what it read before, and an account without a twin
-- reads no row more than before.
--
-- pg-test: tests/pg/bank-reconciliation-twin-rows.pg.test.ts

-- 1. The rule ------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.bank_account_twin_rows(
  p_company_id uuid,
  p_account_number text,
  p_currency text,
  p_cash_account_id uuid,
  p_include_unassigned boolean
)
 RETURNS TABLE (transaction_id uuid, journal_entry_id uuid)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
#variable_conflict use_column
BEGIN
  -- Most accounts have no twin: nothing is read for them. A call for another
  -- ledger account than the cash account's own takes no twin rows either.
  IF p_cash_account_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.cash_accounts ca
    JOIN public.cash_accounts tw
      ON tw.company_id = ca.company_id
     AND tw.id <> ca.id
     AND public.normalize_iban(tw.iban) = public.normalize_iban(ca.iban)
     AND upper(tw.currency) = upper(ca.currency)
    WHERE ca.company_id = p_company_id
      AND ca.id = p_cash_account_id
      AND ca.ledger_account = p_account_number
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH twin AS (
    -- The company's other cash accounts for the same bank account.
    SELECT tw.id, tw.ledger_account
    FROM public.cash_accounts ca
    JOIN public.cash_accounts tw
      ON tw.company_id = ca.company_id
     AND tw.id <> ca.id
     AND public.normalize_iban(tw.iban) = public.normalize_iban(ca.iban)
     AND upper(tw.currency) = upper(ca.currency)
    WHERE ca.company_id = p_company_id
      AND ca.id = p_cash_account_id
      AND ca.ledger_account = p_account_number
  ),
  booked AS MATERIALIZED (
    -- Their rows that are not ignored, each with every live verifikat that
    -- books it, and whether that verifikat books it on this account: a line
    -- here, none on the twin's own ledger.
    SELECT t.id AS row_id,
           w.id AS twin_id,
           t.date AS row_date,
           t.amount AS row_amount,
           a.journal_entry_id AS entry_id,
           EXISTS (
             SELECT 1 FROM public.journal_entry_lines l
             WHERE l.journal_entry_id = a.journal_entry_id AND l.account_number = p_account_number
           ) AND NOT EXISTS (
             SELECT 1 FROM public.journal_entry_lines l
             WHERE l.journal_entry_id = a.journal_entry_id AND l.account_number = w.ledger_account
           ) AS here
    FROM twin w
    JOIN public.transactions t
      ON t.company_id = p_company_id AND t.cash_account_id = w.id
    JOIN public.bank_row_anchors a
      ON a.company_id = p_company_id AND a.transaction_id = t.id
    WHERE t.currency = p_currency
      AND NOT t.is_ignored
  ),
  held AS (
    -- The verifikat among them that a row of the account itself is booked by
    -- too: that row is the movement here. Each verifikat once, so many rows
    -- on one samlingsverifikat are not multiplied by its anchors.
    SELECT DISTINCT e.entry_id
    FROM (SELECT DISTINCT x.entry_id FROM booked x) e
    JOIN public.bank_row_anchors b
      ON b.company_id = p_company_id AND b.journal_entry_id = e.entry_id
    JOIN public.transactions o
      ON o.company_id = p_company_id AND o.id = b.transaction_id
    WHERE o.currency = p_currency
      AND NOT o.is_ignored
      AND (o.cash_account_id = p_cash_account_id OR (p_include_unassigned AND o.cash_account_id IS NULL))
    UNION
    -- And the verifikat that books rows of two twins (a bank account on three
    -- cash accounts or more): one movement two connections brought in, or a
    -- payment in parts, which cannot be told apart here. Neither row is the
    -- account's own, so both stay out, as before this rule, never counted
    -- twice.
    SELECT x.entry_id
    FROM booked x
    GROUP BY x.entry_id
    HAVING count(DISTINCT x.twin_id) > 1
  ),
  open_own AS MATERIALIZED (
    -- The account's own open work: rows a person has yet to book, link or
    -- ignore. Read once, and only when a twin row is left to judge.
    SELECT o.date, o.amount
    FROM public.open_bank_rows o
    WHERE o.company_id = p_company_id
      AND o.currency = p_currency
      AND (o.cash_account_id = p_cash_account_id OR (p_include_unassigned AND o.cash_account_id IS NULL))
  )
  -- A row anchored to one verifikat both by its pointer and by a link is one
  -- pair.
  SELECT DISTINCT x.row_id, x.entry_id
  FROM booked x
  WHERE NOT EXISTS (
    SELECT 1
    FROM booked y
    WHERE y.row_id = x.row_id
      AND (NOT y.here OR y.entry_id IN (SELECT h.entry_id FROM held h))
  )
    -- Its possible copy is open work on the account: the same amount within
    -- three days (the booking guard's sibling window). The row waits.
    AND NOT EXISTS (
      SELECT 1
      FROM open_own o
      WHERE o.amount = x.row_amount
        AND o.date BETWEEN x.row_date - 3 AND x.row_date + 3
    );
END;
$function$;

COMMENT ON FUNCTION public.bank_account_twin_rows(uuid, text, text, uuid, boolean) IS
  'The booked rows of a reconnect twin (another cash account of the company with the same normalize_iban and currency) that count on the bank account p_cash_account_id, whose ledger account is p_account_number: not ignored, booked by a live verifikat (bank_row_anchors), every such verifikat with a line on p_account_number and none on the twin''s ledger, none of them booking a row of the account itself (its own rows, and the unassigned ones when p_include_unassigned, ignored ones aside) or rows of two twins, and no open row of the account (open_bank_rows) of the same amount within three days, the booking guard''s possible copy. One row per twin row and verifikat. Read by get_bank_reconciliation_facts, get_bank_reconciliation_items and get_bank_balance_facts.';

-- 2. get_bank_reconciliation_facts ------------------------------------------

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
  v_twin_rows uuid[];
  v_twin_entries uuid[];
BEGIN
  -- The booked rows of a reconnect twin (the same IBAN and currency on
  -- another cash account) whose verifikat book them on this account, and
  -- those verifikat (bank_account_twin_rows): rows of this account's bank
  -- side, and verifikat settled here as its own rows' are. None without a
  -- cash account, and none for an account that has no twin.
  SELECT coalesce(array_agg(DISTINCT w.transaction_id), '{}'::uuid[]),
         coalesce(array_agg(DISTINCT w.journal_entry_id), '{}'::uuid[])
    INTO v_twin_rows, v_twin_entries
  FROM public.bank_account_twin_rows(
    p_company_id, p_account_number, p_currency, p_cash_account_id, p_include_unassigned
  ) w;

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
          -- A reconnect twin's booked row that books its verifikat here.
          OR t.id = ANY (v_twin_rows)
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
      UNION ALL
      -- The verifikat a counted twin row books.
      SELECT x.id FROM unnest(v_twin_entries) AS x(id)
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
          -- A reconnect twin's booked row that books its verifikat here.
          OR t.id = ANY (v_twin_rows)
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
    ) g
    -- A verifikat a counted twin row books is settled here (settled_here
    -- above, on the indexed path).
    WHERE g.journal_entry_id <> ALL (v_twin_entries);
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
                 OR (p_include_unassigned AND t.cash_account_id IS NULL)
                 OR t.id = ANY (v_twin_rows))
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

-- 3. get_bank_reconciliation_items ------------------------------------------

CREATE OR REPLACE FUNCTION public.get_bank_reconciliation_items(p_company_id uuid, p_account_number text, p_currency text, p_cash_account_id uuid, p_include_unassigned boolean, p_date_from date, p_date_to date, p_with_rows boolean, p_with_ledger boolean, p_matched_offset integer, p_matched_limit integer, p_matched_after_open boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
  v_from date := p_date_from;
  v_lo date := coalesce(p_date_from, '-infinity'::date);
  v_hi date := coalesce(p_date_to, 'infinity'::date);
  v_indexed boolean := public.ledger_account_days_ready(p_company_id);
  v_ib_floor date;
  v_rows jsonb;
  v_history_start date;
  v_unlinked uuid[];
  v_lines jsonb;
  v_year_starts jsonb;
  -- A reconnect twin's booked rows that count here (bank_account_twin_rows),
  -- as get_bank_reconciliation_facts counts them.
  v_twin_rows uuid[];
BEGIN
  -- The window get_bank_reconciliation_facts counts: an opening balance inside
  -- it restates everything before it, on the bank side and the ledger side.
  SELECT f.floor_date INTO v_ib_floor
  FROM public.account_ib_floor(p_company_id, p_account_number, p_date_to) f;
  IF v_ib_floor >= v_lo THEN
    v_from := v_ib_floor;
    v_lo := v_ib_floor;
  END IF;

  IF p_with_rows OR p_with_ledger THEN
    SELECT coalesce(array_agg(DISTINCT w.transaction_id), '{}'::uuid[]) INTO v_twin_rows
    FROM public.bank_account_twin_rows(
      p_company_id, p_account_number, p_currency, p_cash_account_id, p_include_unassigned
    ) w;

    WITH company_tx AS MATERIALIZED (
      SELECT t.id, t.date, t.amount, t.journal_entry_id, t.potential_journal_entry_id, t.is_ignored,
             t.currency, t.cash_account_id
      FROM public.transactions t
      WHERE t.company_id = p_company_id
    ),
    tx AS MATERIALIZED (
      SELECT t.id, t.date, t.journal_entry_id, t.is_ignored
      FROM company_tx t
      WHERE t.currency = p_currency
        AND (
          p_cash_account_id IS NULL
          OR t.cash_account_id = p_cash_account_id
          OR (p_include_unassigned AND t.cash_account_id IS NULL)
          -- A reconnect twin's booked row that books its verifikat here.
          OR t.id = ANY (v_twin_rows)
        )
    ),
    links AS MATERIALIZED (
      SELECT l.id, l.transaction_id, l.journal_entry_id, l.role, l.created_at
      FROM public.transaction_voucher_links l
      WHERE l.company_id = p_company_id
    ),
    -- Live (posted or reversed) verifikat with a line on the account, and
    -- their dates.
    bank_entries AS MATERIALIZED (
      SELECT a.journal_entry_id AS id, a.entry_date
      FROM public.ledger_account_entries a
      WHERE v_indexed
        AND a.company_id = p_company_id
        AND a.fiscal_period_id IN (SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id)
        AND a.account_number = p_account_number
      UNION ALL
      SELECT e.id, e.entry_date
      FROM public.journal_entries e
      WHERE NOT v_indexed
        AND e.id IN (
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
    link_anchor AS (
      SELECT k.transaction_id, max(be.entry_date) AS entry_date
      FROM links k
      JOIN bank_entries be ON be.id = k.journal_entry_id
      GROUP BY k.transaction_id
    ),
    unbooked AS MATERIALIZED (
      SELECT u.id
      FROM public.unbooked_bank_rows u
      WHERE u.company_id = p_company_id
    ),
    -- A row's first link, bank_line anchors before supplementary ones.
    first_link AS (
      SELECT DISTINCT ON (k.transaction_id) k.transaction_id, k.journal_entry_id
      FROM links k
      ORDER BY k.transaction_id, (k.role <> 'bank_line'), k.created_at, k.id
    ),
    listed AS (
      SELECT tx.id, tx.date, tx.journal_entry_id, tx.is_ignored,
             ub.id IS NULL AS linked,
             fl.journal_entry_id AS first_link_id,
             -- The status's anchor: the later of the pointer's verifikat and
             -- the linked ones, among those with a line on the account.
             CASE WHEN ub.id IS NULL THEN coalesce(greatest(bp.entry_date, la.entry_date), tx.date) ELSE tx.date END AS anchor_date
      FROM tx
      LEFT JOIN unbooked ub ON ub.id = tx.id
      LEFT JOIN bank_entries bp ON bp.id = tx.journal_entry_id
      LEFT JOIN link_anchor la ON la.transaction_id = tx.id
      LEFT JOIN first_link fl ON fl.transaction_id = tx.id
    ),
    member AS MATERIALIZED (
      SELECT x.id, x.date, x.is_ignored, x.linked,
             CASE WHEN x.linked THEN coalesce(x.journal_entry_id, x.first_link_id) END AS linked_journal_entry_id
      FROM listed x
      WHERE p_with_rows
        AND x.anchor_date >= v_lo
        AND x.anchor_date <= v_hi
    ),
    picked AS (
      SELECT m.*, false AS matched_slice
      FROM member m
      WHERE m.is_ignored OR NOT m.linked
      UNION ALL
      SELECT s.*, true
      FROM (
        SELECT m.*
        FROM member m
        WHERE NOT m.is_ignored AND m.linked
        ORDER BY m.date DESC, m.id
        OFFSET greatest(p_matched_offset, 0)
        LIMIT greatest(
          p_matched_limit - CASE WHEN p_matched_after_open
            THEN (SELECT count(*) FROM member o WHERE o.is_ignored OR NOT o.linked) ELSE 0 END,
          0
        )
      ) s
    ),
    -- The listing's columns, read for the rows it returns only.
    shown AS (
      SELECT p.matched_slice,
             jsonb_build_object(
               'id', t.id, 'date', t.date, 'description', t.description, 'merchant_name', t.merchant_name,
               'amount', t.amount, 'currency', t.currency, 'journal_entry_id', t.journal_entry_id,
               'potential_journal_entry_id', t.potential_journal_entry_id,
               'potential_match_method', t.potential_match_method,
               'potential_match_confidence', t.potential_match_confidence,
               'is_ignored', t.is_ignored, 'reconciliation_method', t.reconciliation_method,
               'linked', p.linked, 'linked_journal_entry_id', p.linked_journal_entry_id) AS row,
             p.date, p.id
      FROM picked p
      JOIN public.transactions t ON t.id = p.id AND t.company_id = p_company_id
    )
    SELECT
      CASE WHEN p_with_rows THEN jsonb_build_object(
        'open_rows', coalesce((
          SELECT jsonb_agg(x.row ORDER BY x.date DESC, x.id) FROM shown x WHERE NOT x.matched_slice
        ), '[]'::jsonb),
        'matched_count', (SELECT count(*) FROM member m WHERE NOT m.is_ignored AND m.linked),
        'matched_rows', coalesce((
          SELECT jsonb_agg(x.row ORDER BY x.date DESC, x.id) FROM shown x WHERE x.matched_slice
        ), '[]'::jsonb)
      ) END,
      -- The first day the bank side covers on this account (crm#1221),
      -- ignored rows included, as fetchBankHistoryStart reads it.
      CASE WHEN p_with_ledger THEN (SELECT min(tx.date) FROM tx) END,
      -- get_unlinked_gl_lines' narrowing (bank_account_unlinked_entries, that
      -- is bank_account_candidate_entries without the matched ones) on the
      -- rows already read: the window's verifikat on the account that no bank
      -- row of this account points at. A row on another cash account settles
      -- that account's line, not this one; a row with no cash account settles
      -- every account unless a primary cash account on another ledger claims
      -- such rows. The lines function judges each verifikat in full, and
      -- drops the reversed ones, the IB and the storno.
      CASE WHEN p_with_ledger AND v_indexed THEN (
        SELECT coalesce(array_agg(be.id ORDER BY be.id), '{}'::uuid[])
        FROM bank_entries be
        WHERE be.entry_date >= v_lo
          AND be.entry_date <= v_hi
          -- A hashed lookup; the subquery holds no NULL, so NOT IN is NOT EXISTS.
          AND be.id NOT IN (
            SELECT t.journal_entry_id
            FROM company_tx t
            LEFT JOIN public.cash_accounts ca ON ca.id = t.cash_account_id
            WHERE t.journal_entry_id IS NOT NULL
              AND (
                ca.ledger_account = p_account_number
                OR (
                  ca.ledger_account IS NULL
                  AND NOT EXISTS (
                    SELECT 1
                    FROM public.cash_accounts pca
                    WHERE pca.company_id = p_company_id
                      AND pca.is_primary
                      AND pca.ledger_account <> p_account_number
                  )
                )
              )
          )
      ) END
    INTO v_rows, v_history_start, v_unlinked;
  END IF;

  IF p_with_ledger THEN
    IF v_unlinked IS NULL THEN
      v_unlinked := public.bank_account_unlinked_entries(p_company_id, p_account_number, v_from, p_date_to);
    END IF;
    SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.entry_date, g.voucher_number, g.line_id), '[]'::jsonb)
      INTO v_lines
    FROM public.bank_account_unlinked_lines(p_company_id, p_account_number, v_from, p_date_to, v_unlinked) g;

    IF jsonb_array_length(v_lines) > 0 THEN
      SELECT coalesce(jsonb_agg(fp.period_start), '[]'::jsonb) INTO v_year_starts
      FROM public.fiscal_periods fp
      WHERE fp.company_id = p_company_id;
    END IF;
  END IF;

  RETURN coalesce(v_rows, '{}'::jsonb) || jsonb_build_object(
    'history_start', v_history_start,
    'ledger_lines', coalesce(v_lines, '[]'::jsonb),
    'fiscal_year_starts', coalesce(v_year_starts, '[]'::jsonb)
  );
END;
$function$;

-- 4. get_bank_balance_facts ---------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_bank_balance_facts(p_company_id uuid, p_cash_account_id uuid, p_include_unassigned boolean, p_currency text, p_through date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  WITH open_rows AS MATERIALIZED (
    SELECT o.id
    FROM public.open_bank_rows o
    WHERE o.company_id = p_company_id
  ),
  -- A reconnect twin's booked rows that count on this account
  -- (bank_account_twin_rows), as get_bank_reconciliation_facts counts them.
  -- Read once: none for an account without a twin.
  twin_rows AS MATERIALIZED (
    SELECT w.transaction_id AS id
    FROM public.cash_accounts ca
    CROSS JOIN LATERAL public.bank_account_twin_rows(
      p_company_id, ca.ledger_account, p_currency, p_cash_account_id, p_include_unassigned
    ) w
    WHERE ca.company_id = p_company_id
      AND ca.id = p_cash_account_id
  ),
  scoped AS (
    SELECT
      t.date,
      t.amount,
      t.is_ignored,
      -- In the select list on purpose: an uncorrelated IN here is a hashed
      -- subplan, built once. As a join it re-ran the view per row.
      (t.id IN (SELECT r.id FROM open_rows r)) AS unbooked
    FROM public.transactions t
    WHERE t.company_id = p_company_id
      AND t.currency = p_currency
      AND (
        t.cash_account_id = p_cash_account_id
        OR (p_include_unassigned AND t.cash_account_id IS NULL)
        OR t.id IN (SELECT w.id FROM twin_rows w)
      )
      AND t.date <= p_through
  )
  SELECT jsonb_build_object(
    'history_start', min(s.date) FILTER (WHERE NOT s.is_ignored),
    'rows_count', count(*) FILTER (WHERE NOT s.is_ignored),
    'rows_total', coalesce(sum(s.amount) FILTER (WHERE NOT s.is_ignored), 0),
    'unbooked_count', count(*) FILTER (WHERE s.unbooked),
    'unbooked_total', coalesce(sum(s.amount) FILTER (WHERE s.unbooked), 0),
    'ignored_count', count(*) FILTER (WHERE s.is_ignored),
    'ignored_total', coalesce(sum(s.amount) FILTER (WHERE s.is_ignored), 0)
  )
  FROM scoped s;
$function$;

REVOKE ALL ON FUNCTION public.bank_account_twin_rows(uuid, text, text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bank_account_twin_rows(uuid, text, text, uuid, boolean) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_bank_reconciliation_facts(uuid, text, text, uuid, boolean, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_bank_reconciliation_facts(uuid, text, text, uuid, boolean, date, date) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_bank_reconciliation_items(uuid, text, text, uuid, boolean, date, date, boolean, boolean, integer, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_bank_reconciliation_items(uuid, text, text, uuid, boolean, date, date, boolean, boolean, integer, integer, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_bank_balance_facts(uuid, uuid, boolean, text, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_bank_balance_facts(uuid, uuid, boolean, text, date) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
