-- get_observed_parties: a ranking reads the money the ledger already keeps
-- per voucher, not every voucher's lines, and only for the window asked about.
--
-- What happened. The Parter page and the SIE import's party suggestions rank a
-- company's counterparts, which takes the money of every voucher in the
-- window. It was read from journal_entry_lines with one index probe per
-- voucher (20261119223000). Verifikat ids are random and a line carries no
-- company, so each probe lands on its own pages: with a cold cache nine tenths
-- of a large company's call were these probes, and the longest calls came
-- near 30 s. That is why this RPC is on the list of those given 30 s instead
-- of 8.
--
-- What changes.
--   1. A call that ranks reads ledger_account_entries, which keeps the debit and
--      credit sum and the number of lines per voucher and account, in step
--      with every write (20261201170100), and has the company and the fiscal
--      year first in its key.
--   2. The window is an index condition. It was a filter, so the vouchers of
--      every year were read for a window of twelve months, the one the Parter
--      page opens on.
--   3. A voucher written before the sums existed has none until the night fill
--      reaches it. Its lines are read as before, voucher by voucher, so the
--      answer is right from the start, and the gain comes as the sums are
--      filled. A call for named keys only (p_limit 0) reads the lines of
--      those few vouchers, as before.
--   4. ledger_entry_sums_pending lists every company without complete sums,
--      those that have used the most voucher numbers first. It listed only
--      those whose opening balance needed them.
--
-- The same answer: the pg test holds it equal to the function's earlier bodies
-- (20261119223000, 20261123005000), with the sums filled, missing and half
-- filled. Like the reports that read these
-- summaries, it relies on the triggers that keep them in step; a company whose
-- summaries are not built is read from its lines. Both tables are read under
-- the caller's own policies, which let in the same companies. Bodies are
-- restated from 20261126011500 and 20261201170100; signatures, SET clauses,
-- security and grants are unchanged. No journal entry is changed.
--
-- pg-test: tests/pg/observed-parties-rpc.pg.test.ts

CREATE OR REPLACE FUNCTION public.get_observed_parties(
  p_company_id uuid,
  p_from_date date DEFAULT NULL,
  p_limit integer DEFAULT 200,
  p_keys text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
SET enable_nestloop TO 'off'
AS $$
  -- The window is one plain comparison in each read, so that it can be an
  -- index condition. As "no window OR later than" it was a filter, and a
  -- coalesce() would be one too for a signed-in member: only expressions
  -- Postgres knows to be safe run before the row-level policies. A filter
  -- reads all the years of a company that is asked about one.
  --
  -- Ranking nothing (p_limit <= 0): the descriptions in the window whose key is
  -- named, so that entries below probes only their vouchers. Each distinct
  -- description of the window is keyed here once, before any voucher is read.
  -- Not read when the call ranks.
  WITH named AS MATERIALIZED (
    SELECT d.description
    FROM (
      SELECT DISTINCT je.description
      FROM public.journal_entries je
      WHERE je.company_id = p_company_id
        AND je.entry_date >= CASE WHEN p_from_date IS NULL THEN '-infinity'::date ELSE p_from_date END
    ) d
    WHERE cardinality(p_keys) > 0
      AND public.ledger_key(d.description) IN (SELECT unnest(p_keys))
  ),
  entries AS MATERIALIZED (
    SELECT je.id, je.fiscal_period_id, je.entry_date, je.description
    FROM public.journal_entries je
    WHERE je.company_id = p_company_id
      AND je.status = 'posted'
      AND je.source_type NOT IN ('storno', 'opening_balance', 'year_end', 'vat_settlement')
      AND je.entry_date >= CASE WHEN p_from_date IS NULL THEN '-infinity'::date ELSE p_from_date END
      AND je.description IS NOT NULL
      AND btrim(je.description) <> ''
      AND (coalesce(p_limit, 200) > 0 OR je.description IN (SELECT n.description FROM named n))
      AND NOT EXISTS (
        SELECT 1 FROM public.transactions t
        WHERE t.journal_entry_id = je.id
          AND t.merchant_name IS NOT NULL
          AND btrim(t.merchant_name) <> ''
        -- OFFSET 0 keeps this a probe of idx_transactions_journal_entry_id per
        -- voucher. As an anti join it was planned as a merge over every tenant's
        -- transactions, however few vouchers were asked about.
        OFFSET 0
      )
  ),
  -- A call that ranks reads every voucher of the window, so its money comes
  -- from the sums ledger_account_entries keeps per voucher and account
  -- (20261201170100): one index range for each fiscal year the window's
  -- vouchers belong to. The years are taken from the vouchers and not from
  -- their own dates: older books hold vouchers dated outside their year.
  -- Verifikat ids are random, so reading the lines instead is a page of the
  -- index and one of the table, wherever they lie, for every voucher.
  how AS MATERIALIZED (
    SELECT coalesce(p_limit, 200) > 0 AND public.ledger_account_days_ready(p_company_id) AS by_sums
  ),
  located AS MATERIALIZED (
    SELECT s.journal_entry_id,
           array_agg(s.account_number) FILTER (WHERE s.account_number ~ '^[3-8][0-9]{3}$') AS result_accounts,
           array_agg(s.line_count) FILTER (WHERE s.account_number ~ '^[3-8][0-9]{3}$') AS account_lines,
           coalesce(sum(s.debit) FILTER (WHERE s.account_number ~ '^[4-7][0-9]{3}$'), 0) AS expense_sek,
           coalesce(sum(s.credit) FILTER (WHERE s.account_number ~ '^3[0-9]{3}$'), 0) AS revenue_sek,
           -- Written before the sums existed, and not reached by the night fill.
           bool_or(s.debit IS NULL OR s.credit IS NULL) AS unfilled
    FROM (SELECT DISTINCT e.fiscal_period_id AS id FROM entries e) p
    CROSS JOIN LATERAL (
      SELECT a.journal_entry_id, a.account_number, a.line_count, a.debit, a.credit
      FROM public.ledger_account_entries a
      WHERE a.company_id = p_company_id
        AND a.fiscal_period_id = p.id
        AND a.account_number >= '3000' AND a.account_number < '9000'
        AND a.entry_date >= CASE WHEN p_from_date IS NULL THEN '-infinity'::date ELSE p_from_date END
        AND a.line_count > 0
      OFFSET 0
    ) s
    WHERE (SELECT h.by_sums FROM how h)
    GROUP BY s.journal_entry_id
  ),
  -- The vouchers whose lines are read: all a call for named keys is about, and
  -- when ranking only those without their sums.
  by_lines AS MATERIALIZED (
    SELECT e.id, e.entry_date, e.description
    FROM entries e
    WHERE NOT (SELECT h.by_sums FROM how h)
       OR e.id IN (SELECT l.journal_entry_id FROM located l WHERE l.unfilled)
  ),
  -- Money per voucher, in SEK: expense = debit on 4xxx-7xxx, revenue = credit
  -- on 3xxx. Vouchers with neither (pure balance-sheet movements) are not
  -- parties' business. account_lines says how many of the voucher's lines
  -- are on each of result_accounts.
  --
  -- Lines are one aggregate per voucher in a LATERAL subquery: Postgres cannot
  -- flatten an aggregate subquery into a join, so the plan always probes
  -- idx_journal_entry_lines_entry_account once per voucher, and never scans
  -- every tenant's result-account lines.
  money AS MATERIALIZED (
    SELECT e.id, e.entry_date, e.description, x.result_accounts, x.account_lines, x.expense_sek, x.revenue_sek
    FROM by_lines e
    CROSS JOIN LATERAL (
      SELECT array_agg(l.account_number) FILTER (WHERE l.account_number ~ '^[3-8][0-9]{3}$') AS result_accounts,
             array_agg(1) FILTER (WHERE l.account_number ~ '^[3-8][0-9]{3}$') AS account_lines,
             coalesce(sum(l.debit_amount) FILTER (WHERE l.account_number ~ '^[4-7][0-9]{3}$'), 0) AS expense_sek,
             coalesce(sum(l.credit_amount) FILTER (WHERE l.account_number ~ '^3[0-9]{3}$'), 0) AS revenue_sek
      FROM public.journal_entry_lines l
      -- Every contributing account is in this range, so the probe reads only
      -- result-account lines. Keep the exact regexes above: non-four-digit
      -- account strings still do not count.
      WHERE l.journal_entry_id = e.id
        AND l.account_number >= '3000' AND l.account_number < '9000'
    ) x
    WHERE x.expense_sek > 0 OR x.revenue_sek > 0
    UNION ALL
    SELECT e.id, e.entry_date, e.description, s.result_accounts, s.account_lines, s.expense_sek, s.revenue_sek
    FROM entries e
    JOIN located s ON s.journal_entry_id = e.id
    WHERE NOT s.unfilled
      AND (s.expense_sek > 0 OR s.revenue_sek > 0)
  ),
  -- Normalize once per distinct eligible description, after money filtering.
  -- Materialization prevents inlining the normalizer back into the line join.
  descriptions AS MATERIALIZED (
    SELECT description, public.ledger_key(description) AS k
    FROM (SELECT DISTINCT description FROM money) d
  ),
  keyed AS MATERIALIZED (
    SELECT m.*, d.k FROM money m JOIN descriptions d USING (description) WHERE d.k <> ''
  ),
  agg AS (
    SELECT k,
           mode() WITHIN GROUP (ORDER BY description) AS display_name,
           count(*)::bigint AS occurrences,
           count(DISTINCT description)::int AS variant_count,
           (array_agg(DISTINCT description))[1:8] AS variants,
           sum(expense_sek) AS expense_sek,
           sum(revenue_sek) AS revenue_sek,
           min(entry_date) AS first_seen,
           max(entry_date) AS last_seen
    FROM keyed
    GROUP BY k
  ),
  -- Ranking uses the complete history. Enrich only the returned keys below:
  -- the top p_limit by money (at most 1000; none at 0 or below), plus every
  -- key named in p_keys whatever its rank. The named keys are an IN list
  -- (hashed), never = ANY over the array per row.
  ranked AS MATERIALIZED (
    SELECT k FROM agg ORDER BY (expense_sek + revenue_sek) DESC, occurrences DESC, display_name
    LIMIT greatest(0, least(coalesce(p_limit, 200), 1000))
  ),
  selected AS MATERIALIZED (
    SELECT a.* FROM agg a
    WHERE a.k IN (SELECT r.k FROM ranked r UNION SELECT unnest(coalesce(p_keys, '{}'::text[])))
  ),
  selected_entries AS MATERIALIZED (
    SELECT k.* FROM keyed k JOIN selected s ON s.k = k.k
  ),
  distinct_dates AS (SELECT DISTINCT k, entry_date FROM selected_entries),
  gaps AS (
    SELECT k, (entry_date - lag(entry_date) OVER (PARTITION BY k ORDER BY entry_date)) AS gap
    FROM distinct_dates
  ),
  recur AS (
    SELECT k, round(percentile_cont(0.5) WITHIN GROUP (ORDER BY gap))::int AS cadence_days
    FROM gaps WHERE gap IS NOT NULL GROUP BY k
  ),
  -- Dominant result account (3xxx-8xxx) and its Laplace-smoothed share.
  acct_counts AS (
    SELECT b.k, l.account_number, sum(l.line_count)::bigint AS cnt
    FROM selected_entries b
    CROSS JOIN LATERAL unnest(b.result_accounts, b.account_lines) AS l(account_number, line_count)
    GROUP BY b.k, l.account_number
  ),
  acct_totals AS (SELECT k, sum(cnt) AS total FROM acct_counts GROUP BY k),
  dominant AS (
    SELECT DISTINCT ON (ac.k) ac.k, ac.account_number, ac.cnt, at.total
    FROM acct_counts ac JOIN acct_totals at ON at.k = ac.k
    ORDER BY ac.k, ac.cnt DESC, ac.account_number
  )
  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'key', a.k,
        'name', a.display_name,
        'variants', to_jsonb(a.variants),
        'variant_count', a.variant_count,
        'occurrences', a.occurrences,
        'expense_sek', round(a.expense_sek)::bigint,
        'revenue_sek', round(a.revenue_sek)::bigint,
        'first_seen', a.first_seen,
        'last_seen', a.last_seen,
        'cadence_days', r.cadence_days,
        'dominant_account_number', d.account_number,
        'dominant_account_share',
          CASE WHEN d.total > 0 THEN round((d.cnt + 1)::numeric / (d.total + 2), 2) ELSE NULL END,
        'dominant_account_count', d.cnt,
        'dominant_account_total', d.total
      )
      ORDER BY (a.expense_sek + a.revenue_sek) DESC, a.occurrences DESC, a.display_name
    ),
    '[]'::jsonb
  )
  FROM selected a
  LEFT JOIN recur r ON r.k = a.k
  LEFT JOIN dominant d ON d.k = a.k;
$$;

CREATE OR REPLACE FUNCTION public.ledger_entry_sums_pending(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT r.company_id
  FROM public.ledger_account_days_companies r
  -- Large companies first, by the voucher numbers they have used: counting
  -- their verifikat here would itself be a long read.
  LEFT JOIN (
    SELECT v.company_id, sum(v.last_number) AS numbers
    FROM public.voucher_sequences v
    GROUP BY v.company_id
  ) s ON s.company_id = r.company_id
  WHERE NOT EXISTS (
    SELECT 1 FROM public.ledger_entry_sums_companies t WHERE t.company_id = r.company_id
  )
  ORDER BY s.numbers DESC NULLS LAST, r.company_id
  LIMIT greatest(coalesce(p_limit, 0), 0)
$$;

NOTIFY pgrst, 'reload schema';
