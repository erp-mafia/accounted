-- cash_account_ledger_evidence: the 'transactions' kind reads only the
-- verifikat an open bank row can fit, found in the locator, instead of every
-- verifikat of the day.
--
-- What happened. For every day with an open row on a connected account, the
-- 'transactions' kind read every posted verifikat of the day and probed
-- journal_entry_lines once per verifikat (and, under RLS, journal_entries
-- once more per line) for a 19xx line with the amount of an open row. For a
-- company whose bank days carry tens of thousands of verifikat that is one
-- random page per verifikat: over a second warm, and past the 8 s statement
-- timeout on a cold cache, which took the ledger suggestion of the bank
-- pages down (GET /api/cash-accounts/ledger-suggestions). Almost none of
-- those verifikat can match: a day's few open rows meet thousands of them.
--
-- What changes. Once the company's ledger summaries are built
-- (ledger_account_days_ready), the locator (ledger_account_entries, one row
-- per verifikat and account, with the sums of the verifikat's lines there
-- since 20261201170100) names each day's verifikat with a 19xx line, read
-- once for all the days. A verifikat whose only line on an account has an
-- amount no open row of the day has cannot match on that account; one with
-- several lines on an account, or whose sums are not filled in yet, is
-- always read. Only the verifikat left are read, each by its id; the amount
-- rule, the linked-row exclusion and the count after them are unchanged.
-- Foreign-currency accounts (their amount is the line's amount_in_currency,
-- which the locator does not sum), companies whose summaries are not built,
-- and any day whose locator rows count fewer 19xx lines than the day
-- summaries do (a locator row missing) read every verifikat of the day, as
-- before. The 'balance' kind is unchanged.
--
-- Same rows out: every case in tests/pg/cash-account-ledger-evidence.pg.test.ts
-- compares the built company (the locator read) with the same company not
-- built (the line read); new cases cover several lines on the account, a
-- locator row without its sums, a locator row missing, and a day where
-- nothing fits.
--
-- Everything else in the body is copied from 20261125130000, the latest
-- migration that defines the function. SECURITY INVOKER, the grants and the
-- comment stay as they are (CREATE OR REPLACE keeps grants and comment).
--
-- pg-test: tests/pg/cash-account-ledger-evidence.pg.test.ts
CREATE OR REPLACE FUNCTION public.cash_account_ledger_evidence(p_company_id uuid)
RETURNS TABLE (
  cash_account_id uuid,
  kind            text,
  ledger_account  text,
  hits            integer,
  balance_date    date
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH accounts AS MATERIALIZED (
    SELECT ca.id, ca.currency, ca.balance
    FROM public.cash_accounts ca
    WHERE ca.company_id = p_company_id
      AND ca.enabled
      AND ca.bank_connection_id IS NOT NULL
  ),
  -- Every bank row of those accounts per account and day, read once.
  row_days AS MATERIALIZED (
    SELECT
      a.id AS cash_account_id,
      a.currency,
      a.balance,
      t.date AS day,
      sum(t.amount) AS net,
      bool_and(COALESCE(t.currency = a.currency, false)) AS in_currency,
      -- The day's unbooked rows: what the verifikat matcher would try.
      array_agg(round(t.amount, 2)) FILTER (
        WHERE t.journal_entry_id IS NULL
          AND t.is_ignored = false
          AND t.currency = a.currency
          AND t.amount <> 0
      ) AS unbooked
    FROM accounts a
    JOIN public.transactions t
      ON t.company_id = p_company_id
     AND t.cash_account_id = a.id
    GROUP BY a.id, a.currency, a.balance, t.date
  ),
  -- 'transactions'. Once the company's ledger summaries are built
  -- (ledger_account_days_ready, 20261023093900), the verifikat a SEK
  -- account's open rows can fit come from the locator: one read of the
  -- company's 19xx locator rows over the days of those rows, one row per
  -- day. A verifikat with one line on an account carries that line's SEK
  -- amount there (the locator's sums, 20261201170100); one with several
  -- lines on it, or whose sums are not filled in yet, carries none and is
  -- always read.
  located_days AS MATERIALIZED (
    SELECT
      a.entry_date AS day,
      array_agg(a.journal_entry_id) AS entry_ids,
      array_agg(CASE WHEN a.line_count = 1 THEN round(a.debit - a.credit, 2) END) AS amounts,
      sum(a.line_count) AS line_count
    FROM public.ledger_account_entries a
    WHERE public.ledger_account_days_ready(p_company_id)
      AND a.company_id = p_company_id
      AND a.fiscal_period_id IN (SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id)
      AND a.account_number >= '1900'
      AND a.account_number < '2000'
      AND a.account_number ~ '^19[0-9]{2}$'
      AND a.entry_date >= (SELECT min(d.day) FROM row_days d WHERE d.currency = 'SEK' AND d.unbooked IS NOT NULL)
      AND a.entry_date <= (SELECT max(d.day) FROM row_days d WHERE d.currency = 'SEK' AND d.unbooked IS NOT NULL)
    GROUP BY a.entry_date
  ),
  -- The 19xx lines the day summaries count on the same days. Both are kept
  -- by the same writes (ledger_days_apply_lines); a day whose locator rows
  -- count fewer lines has a locator row missing (ledger_account_days_drift
  -- shows it), and a verifikat could be missed there, so that day reads
  -- every verifikat as before.
  summary_days AS MATERIALIZED (
    SELECT s.entry_date AS day, sum(s.line_count) AS line_count
    FROM public.ledger_account_days s
    WHERE public.ledger_account_days_ready(p_company_id)
      AND s.company_id = p_company_id
      AND s.fiscal_period_id IN (SELECT fp.id FROM public.fiscal_periods fp WHERE fp.company_id = p_company_id)
      AND s.account_number >= '1900'
      AND s.account_number < '2000'
      AND s.account_number ~ '^19[0-9]{2}$'
      AND s.entry_date >= (SELECT min(d.day) FROM row_days d WHERE d.currency = 'SEK' AND d.unbooked IS NOT NULL)
      AND s.entry_date <= (SELECT max(d.day) FROM row_days d WHERE d.currency = 'SEK' AND d.unbooked IS NOT NULL)
    GROUP BY s.entry_date
  ),
  -- Per SEK account and day with open rows whose locator rows are whole,
  -- the verifikat whose lines those rows can fit (an empty list when none
  -- can): a verifikat left out here has one line on each of its 19xx
  -- accounts, for an amount no open row of the day has, so the line read
  -- below would drop all its lines. An account and day without a row here (a
  -- foreign-currency account, the summaries not built, or a locator row
  -- missing that day) reads every verifikat of the day, as before.
  day_candidates AS MATERIALIZED (
    SELECT
      d.cash_account_id,
      d.day,
      coalesce(array_agg(DISTINCT c.journal_entry_id) FILTER (WHERE c.journal_entry_id IS NOT NULL), '{}'::uuid[]) AS entry_ids
    FROM row_days d
    LEFT JOIN located_days l ON l.day = d.day
    LEFT JOIN summary_days s ON s.day = d.day
    LEFT JOIN LATERAL (
      SELECT u.journal_entry_id
      FROM unnest(l.entry_ids, l.amounts) AS u(journal_entry_id, amount)
      WHERE u.amount IS NULL OR u.amount = ANY (d.unbooked)
    ) c ON true
    WHERE public.ledger_account_days_ready(p_company_id)
      AND d.currency = 'SEK'
      AND d.unbooked IS NOT NULL
      AND coalesce(l.line_count, 0) = coalesce(s.line_count, 0)
    GROUP BY d.cash_account_id, d.day
  ),
  overlap AS (
    SELECT d.cash_account_id, day_lines.account_number AS ledger_account, sum(day_lines.hits)::integer AS hits
    FROM row_days d
    LEFT JOIN day_candidates dc
      ON dc.cash_account_id = d.cash_account_id
     AND dc.day = d.day
    CROSS JOIN LATERAL (
      -- The day's distinct (ledger account, amount) pairs that some unbooked
      -- row of the day carries, each worth the number of rows with that
      -- amount.
      SELECT k.account_number, sum(cardinality(array_positions(d.unbooked, k.amount))) AS hits
      FROM (
        SELECT DISTINCT line.account_number, line.amount
        FROM (
          SELECT
            l.journal_entry_id,
            l.account_number,
            round(
              CASE
                WHEN d.currency = 'SEK' THEN COALESCE(l.debit_amount, 0) - COALESCE(l.credit_amount, 0)
                WHEN l.currency = d.currency AND l.amount_in_currency IS NOT NULL THEN
                  CASE
                    WHEN COALESCE(l.debit_amount, 0) > 0 THEN abs(l.amount_in_currency)
                    WHEN COALESCE(l.credit_amount, 0) > 0 THEN -abs(l.amount_in_currency)
                  END
              END, 2) AS amount
          FROM (
            -- The candidates' 19xx lines, each verifikat and its lines read
            -- by its id. OFFSET 0 keeps both reads per id: flattened, the
            -- planner may read the whole day, or every 19xx line, instead.
            SELECT v.id AS journal_entry_id, x.account_number, x.debit_amount, x.credit_amount, x.currency, x.amount_in_currency
            FROM unnest(dc.entry_ids) AS c(id)
            CROSS JOIN LATERAL (
              SELECT e.id
              FROM public.journal_entries e
              WHERE e.id = c.id
                AND e.company_id = p_company_id
                AND e.entry_date = d.day
                AND e.status = 'posted'
                AND e.source_type NOT IN ('opening_balance', 'storno')
              OFFSET 0
            ) v
            CROSS JOIN LATERAL (
              SELECT jel.account_number, jel.debit_amount, jel.credit_amount, jel.currency, jel.amount_in_currency
              FROM public.journal_entry_lines jel
              WHERE jel.journal_entry_id = v.id
                AND jel.account_number >= '1900'
                AND jel.account_number < '2000'
                AND jel.account_number ~ '^19[0-9]{2}$'
              OFFSET 0
            ) x
            WHERE dc.cash_account_id IS NOT NULL
            UNION ALL
            -- Otherwise the 19xx lines of every verifikat of the day, as before.
            SELECT je.id, jel.account_number, jel.debit_amount, jel.credit_amount, jel.currency, jel.amount_in_currency
            FROM public.journal_entries je
            JOIN public.journal_entry_lines jel
              ON jel.journal_entry_id = je.id
             AND jel.account_number >= '1900'
             AND jel.account_number < '2000'
             AND jel.account_number ~ '^19[0-9]{2}$'
            WHERE dc.cash_account_id IS NULL
              AND je.company_id = p_company_id
              AND je.entry_date = d.day
              AND je.status = 'posted'
              AND je.source_type NOT IN ('opening_balance', 'storno')
          ) l
        ) line
        WHERE line.amount = ANY (d.unbooked)
          -- A line a bank row linked to its verifikat, by its pointer or
          -- through transaction_voucher_links, carries with the same signed
          -- amount is taken: an open row that fits it is the same movement
          -- delivered twice, or a coincidence, and says nothing about where
          -- the account belongs. The other leg of a transfer between own
          -- accounts has the opposite sign and still counts.
          AND NOT EXISTS (
            SELECT 1
            FROM public.transactions linked
            WHERE linked.journal_entry_id = line.journal_entry_id
              AND linked.company_id = p_company_id
              AND round(linked.amount, 2) = line.amount
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.transaction_voucher_links l
            JOIN public.transactions linked
              ON linked.id = l.transaction_id
             AND linked.company_id = p_company_id
            WHERE l.journal_entry_id = line.journal_entry_id
              AND l.company_id = p_company_id
              AND round(linked.amount, 2) = line.amount
          )
      ) k
      WHERE k.amount = ANY (d.unbooked)
      GROUP BY k.account_number
    ) day_lines
    WHERE d.unbooked IS NOT NULL
    GROUP BY d.cash_account_id, day_lines.account_number
  ),
  -- 'balance', from here on. SEK accounts with a stored balance and every
  -- bank row in SEK.
  bank AS MATERIALIZED (
    SELECT d.cash_account_id, d.balance, min(d.day) AS first_day, max(d.day) AS last_day
    FROM row_days d
    WHERE d.currency = 'SEK'
      AND d.balance IS NOT NULL
    GROUP BY d.cash_account_id, d.balance
    HAVING bool_and(d.in_currency)
  ),
  -- The ledger per day, in SEK (the unit of the debit and credit columns),
  -- over all history up to the last bank row. The opening balances of each
  -- day are kept apart for the floor rule below.
  --
  -- A company whose ledger summaries are built (ledger_account_days_ready,
  -- 20261023093900) reads them: one row per 19xx account and day, the
  -- posted and reversed lines already summed, instead of every 19xx line of
  -- the history. The posted opening balances, which the summaries do not
  -- tell apart, come from the journal (a partial index on source_type holds
  -- them): a handful of verifikat. Whether a day holds a posted line
  -- (has_posted) is left NULL here and asked in candidates, only for the
  -- latest days. Any other company keeps the line read.
  ledger_days AS MATERIALIZED (
    SELECT
      u.account_number,
      u.entry_date,
      sum(u.net) AS net,
      NULL::boolean AS has_posted,
      sum(u.opening_entries) AS opening_entries,
      sum(u.opening_net) AS opening_net
    FROM (
      SELECT
        d.account_number,
        d.entry_date,
        d.debit - d.credit AS net,
        0 AS opening_entries,
        NULL::numeric AS opening_net
      FROM (SELECT max(b.last_day) AS last_day FROM bank b) span
      JOIN public.ledger_account_days d
        ON d.company_id = p_company_id
       AND d.entry_date <= span.last_day
       AND d.account_number >= '1900'
       AND d.account_number < '2000'
       AND d.account_number ~ '^19[0-9]{2}$'
      UNION ALL
      SELECT
        jel.account_number,
        je.entry_date,
        0,
        count(DISTINCT je.id),
        sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))
      FROM (SELECT max(b.last_day) AS last_day FROM bank b) span
      JOIN public.journal_entries je
        ON je.company_id = p_company_id
       AND je.entry_date <= span.last_day
       AND je.status = 'posted'
       AND je.source_type = 'opening_balance'
      JOIN public.journal_entry_lines jel
        ON jel.journal_entry_id = je.id
       AND jel.account_number >= '1900'
       AND jel.account_number < '2000'
       AND jel.account_number ~ '^19[0-9]{2}$'
      GROUP BY jel.account_number, je.entry_date
    ) u
    WHERE public.ledger_account_days_ready(p_company_id)
    GROUP BY u.account_number, u.entry_date
    UNION ALL
    SELECT
      jel.account_number,
      je.entry_date,
      sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) AS net,
      bool_or(je.status = 'posted') AS has_posted,
      count(DISTINCT je.id) FILTER (
        WHERE je.status = 'posted' AND je.source_type = 'opening_balance'
      ) AS opening_entries,
      sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) FILTER (
        WHERE je.status = 'posted' AND je.source_type = 'opening_balance'
      ) AS opening_net
    FROM (SELECT max(b.last_day) AS last_day FROM bank b) span
    CROSS JOIN LATERAL (
      SELECT e.id, e.entry_date, e.status, e.source_type
      FROM public.journal_entries e
      WHERE e.company_id = p_company_id
        AND e.status IN ('posted', 'reversed')
        AND e.entry_date <= span.last_day
    ) je
    JOIN public.journal_entry_lines jel
      ON jel.journal_entry_id = je.id
     AND jel.account_number >= '1900'
     AND jel.account_number < '2000'
     AND jel.account_number ~ '^19[0-9]{2}$'
    WHERE NOT public.ledger_account_days_ready(p_company_id)
    GROUP BY jel.account_number, je.entry_date
  ),
  -- Opening balances that restate the years before them, as
  -- findOpeningBalanceFloor reads them: posted, on the first day of a fiscal
  -- year, and not two or more on one day that cancel on the account.
  opening_floors AS MATERIALIZED (
    SELECT d.account_number, d.entry_date AS day
    FROM ledger_days d
    WHERE d.opening_entries > 0
      AND NOT (d.opening_entries >= 2 AND round(d.opening_net, 2) = 0)
      AND EXISTS (
        SELECT 1
        FROM public.fiscal_periods fp
        WHERE fp.company_id = p_company_id
          AND fp.period_start = d.entry_date
      )
  ),
  candidates AS (
    SELECT DISTINCT b.cash_account_id, b.balance, g.account_number AS ledger_account, c.day
    FROM bank b
    CROSS JOIN (SELECT DISTINCT d.account_number FROM ledger_days d) g
    CROSS JOIN LATERAL (
      SELECT b.first_day - 1 AS day
      UNION ALL
      SELECT b.first_day
      UNION ALL
      -- The latest day a posted line moved the account. A summary day mixes
      -- posted and reversed lines, so for those the journal is asked, newest
      -- day first, until one has a posted line on the account: usually the
      -- first one asked.
      (
        SELECT p.entry_date
        FROM (
          SELECT d.entry_date, d.has_posted
          FROM ledger_days d
          WHERE d.account_number = g.account_number
            AND d.entry_date <= b.last_day
          ORDER BY d.entry_date DESC
          OFFSET 0
        ) p
        WHERE COALESCE(p.has_posted, EXISTS (
          SELECT 1
          FROM public.journal_entries je
          JOIN public.journal_entry_lines jel
            ON jel.journal_entry_id = je.id
           AND jel.account_number = g.account_number
          WHERE je.company_id = p_company_id
            AND je.entry_date = p.entry_date
            AND je.status = 'posted'
        ))
        LIMIT 1
      )
    ) c
    WHERE c.day IS NOT NULL
  ),
  balance_match AS (
    SELECT c.cash_account_id, c.ledger_account, min(c.day) AS balance_date
    FROM candidates c
    CROSS JOIN LATERAL (
      SELECT max(f.day) AS day
      FROM opening_floors f
      WHERE f.account_number = c.ledger_account
        AND f.day <= c.day
    ) ledger_floor
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(d.net), 0) AS balance
      FROM ledger_days d
      WHERE d.account_number = c.ledger_account
        AND d.entry_date <= c.day
        AND (ledger_floor.day IS NULL OR d.entry_date >= ledger_floor.day)
    ) ledger
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(d.net), 0) AS moved
      FROM row_days d
      WHERE d.cash_account_id = c.cash_account_id
        AND d.day > c.day
    ) later
    WHERE round(ledger.balance, 2) <> 0
      AND round(c.balance - later.moved, 2) = round(ledger.balance, 2)
    GROUP BY c.cash_account_id, c.ledger_account
  )
  SELECT o.cash_account_id, 'transactions'::text, o.ledger_account, o.hits, NULL::date
  FROM overlap o
  UNION ALL
  SELECT m.cash_account_id, 'balance'::text, m.ledger_account, NULL::integer, m.balance_date
  FROM balance_match m
  ORDER BY 1, 2, 3;
$$;

NOTIFY pgrst, 'reload schema';
