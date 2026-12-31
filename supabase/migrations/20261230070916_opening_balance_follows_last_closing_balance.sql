-- A fiscal year without an opening balance of its own opens on the closing
-- balance of the year before it.
--
-- What happened. A year that points at no IB verifikat
-- (fiscal_periods.opening_balance_entry_id) opens on balances derived from the
-- years before it: compute_prior_opening_balances, on the summaries, and its
-- line path prior_opening_balance_lines. Both added up every verifikat before
-- the year with the EARLIEST IB verifikat of each account, and took every
-- later IB verifikat for a restatement of the balance already added up. It is
-- not one where the older years are only partly in the app, where the later
-- opening balance came from the old program, or where an older year was
-- changed after it was made. The year that points at it was right, since it
-- opens on that verifikat alone. The year after opened on something else than
-- that year closed with, often out of balance: an account the later opening
-- balance does not name came back with its old amount.
--
-- ÅRL 2 kap. 4 § first paragraph 7: the opening balance of a fiscal year shall
-- equal the closing balance of the year just before it. A departure for special
-- reasons (second paragraph) is an opening balance of its own, which the year
-- points at, and that year still opens on it.
--
-- What changes. Both paths start from the latest earlier year that points at
-- an IB verifikat of its own, and read each year from there on as that year's
-- own reports read it (getOpeningBalances and get_trial_balance_aggregates).
-- prior_opening_balance_years is the one definition of which years those are
-- and which verifikat is the IB verifikat of each.
--
--   * The verifikat the first of those years points at opens it, whatever its
--     status, on its lines alone. When no earlier year points at one, every
--     earlier year is read, as before.
--   * Every other posted and reversed verifikat booked in a year is an event
--     of that year. Booked in, not dated in: an old import left some dated in
--     another year than the one whose reports show them.
--   * A year that points at none can still have an IB verifikat, the one
--     findUnlinkedOpeningBalance finds: the only posted one on its first day,
--     on balance-sheet accounts alone. It is no event of the year. Where the
--     closing balance before the year is known, it adds nothing: the year
--     opens on that. It is known when the year just before is in the app and
--     an earlier year points at an IB verifikat. Elsewhere it opens the
--     accounts nothing in the years read is on before it. Several in one year,
--     one beside the verifikat the year points at, and one with a line on a
--     result account are events of the year.
--   * A reversed verifikat and the storno it names leave nothing behind when
--     both are in one year. In different years each counts in its own, so a
--     year carries the same into every year after it.
--   * The result of each year that ended is carried to the form's closing
--     account, as before (20261024140000).
--
-- Where the years chain, which is every company whose opening balances were
-- made from the closing balance before them, the balances are the same. The
-- debit and credit behind a balance are smaller, since they are those from the
-- last opening balance on.
--
-- Bodies are restated from their newest definitions
-- (prior_opening_balance_lines 20261210140000, compute_prior_opening_balances
-- 20261211055200). Kept from the latter: the left-out verifikat are found by
-- window passes over one index range, never by joining it to itself, the
-- locator is read once into a MATERIALIZED CTE, only when many are left out,
-- and the locator and the summaries are each read as one range of the company.
-- Signatures, SECURITY DEFINER and INVOKER, the SET clauses, owners and grants
-- are unchanged (CREATE OR REPLACE keeps them; the grants are restated as
-- those migrations state them). No verifikat and no year is changed.
--
-- pg-test: tests/pg/opening-balance-chain.pg.test.ts (judged by hand, every
-- path), tests/tool-pg/opening-balance-chain.tool.test.ts (judged by the
-- reports of the year before) and
-- tests/pg/prior-opening-balances-summaries.pg.test.ts (the paths equal).

-- 1 ---------------------------------------------------------------------------

CREATE FUNCTION public.prior_opening_balance_years(
  p_company_id uuid,
  p_period_start date
)
RETURNS TABLE (
  fiscal_period_id uuid,
  period_start date,
  period_end date,
  opening_entry_id uuid,
  points_at boolean,
  closing_before_known boolean
)
LANGUAGE sql
STABLE
SECURITY INVOKER
ROWS 10
SET search_path TO ''
AS $$
  SELECT y.id,
         y.period_start,
         y.period_end,
         coalesce(y.opening_balance_entry_id, marked.id),
         y.opening_balance_entry_id IS NOT NULL,
         -- The year just before is in the app and one of these, and the first
         -- of them points at a verifikat: no later one can.
         coalesce(y.previous_end = y.period_start - 1, false)
           AND bool_or(y.opening_balance_entry_id IS NOT NULL) OVER (ORDER BY y.period_start)
  FROM (
    SELECT fp.id,
           fp.period_start,
           fp.period_end,
           fp.opening_balance_entry_id,
           lag(fp.period_end) OVER (ORDER BY fp.period_start) AS previous_end
    FROM public.fiscal_periods fp
    WHERE fp.company_id = p_company_id
      AND fp.period_start < p_period_start
      AND fp.period_start >= coalesce((
        SELECT max(own.period_start)
        FROM public.fiscal_periods own
        WHERE own.company_id = p_company_id
          AND own.period_start < p_period_start
          AND own.opening_balance_entry_id IS NOT NULL
      ), '-infinity'::date)
  ) y
  LEFT JOIN LATERAL (
    SELECT only_one.id
    FROM (
      SELECT (array_agg(e.id))[1] AS id
      FROM public.journal_entries e
      WHERE y.opening_balance_entry_id IS NULL
        AND e.company_id = p_company_id
        AND e.status = 'posted'
        AND e.source_type = 'opening_balance'
        AND e.entry_date = y.period_start
      HAVING count(*) = 1
    ) only_one
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.journal_entry_lines l
      WHERE l.journal_entry_id = only_one.id
        AND substr(l.account_number, 1, 1) NOT BETWEEN '1' AND '2'
    )
  ) marked ON true
$$;

REVOKE ALL ON FUNCTION public.prior_opening_balance_years(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prior_opening_balance_years(uuid, date) TO authenticated, service_role;

COMMENT ON FUNCTION public.prior_opening_balance_years(uuid, date) IS
  'The fiscal years a derived opening balance on the given day is read from: the latest earlier year that points at an IB verifikat of its own and every year after it, or every earlier year when none does. opening_entry_id is the year''s IB verifikat, no event of the year: the one it points at (points_at), or its only posted one on the first day with balance-sheet lines alone (findUnlinkedOpeningBalance). closing_before_known: the year just before is in the app, and read from a year that points at an IB verifikat, so what its own reports close with is what this one opens on. ÅRL 2 kap. 4 §.';

-- 2 ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.prior_opening_balance_lines(
  p_company_id uuid,
  p_period_start date
)
RETURNS TABLE (account_number text, debit_amount numeric, credit_amount numeric, dimensions jsonb)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH years AS MATERIALIZED (
    SELECT y.fiscal_period_id, y.period_start, y.period_end, y.opening_entry_id, y.points_at, y.closing_before_known
    FROM public.prior_opening_balance_years(p_company_id, p_period_start) y
  ),
  cancelled AS (
    -- The pairs that net to zero inside one year: a reversed verifikat that
    -- is not itself a storno and the storno it names, both booked and dated
    -- in the year. The trial balance counts both; here neither counts, so the
    -- pair leaves its accounts without history. Every other storno and
    -- reversed verifikat counts in the year it is booked in: a storno moved
    -- out of a locked year, a storno of a storno and a pair split by a new
    -- year.
    SELECT x.id
    FROM years y
    JOIN public.journal_entries o ON o.fiscal_period_id = y.fiscal_period_id
    JOIN public.journal_entries s ON s.id = o.reversed_by_id AND s.reverses_id = o.id
    CROSS JOIN LATERAL (VALUES (o.id), (s.id)) AS x(id)
    WHERE o.company_id = p_company_id
      AND o.status = 'reversed'
      AND o.source_type <> 'storno'
      AND o.entry_date BETWEEN y.period_start AND y.period_end
      AND o.entry_date < p_period_start
      AND o.id IS DISTINCT FROM y.opening_entry_id
      AND s.company_id = p_company_id
      AND s.fiscal_period_id = y.fiscal_period_id
      AND s.status IN ('posted', 'reversed')
      AND s.source_type = 'storno'
      AND s.entry_date BETWEEN y.period_start AND y.period_end
      AND s.entry_date < p_period_start
      AND s.id IS DISTINCT FROM y.opening_entry_id
  ),
  event_lines AS (
    -- What the trial balances of the years count as events: every posted and
    -- reversed verifikat booked in the year but its IB verifikat, less the
    -- pairs. In a year the start lies inside, those dated before the start.
    SELECT
      jel.account_number,
      jel.debit_amount,
      jel.credit_amount,
      jel.dimensions,
      y.period_start AS year_start
    FROM years y
    JOIN public.journal_entries je ON je.fiscal_period_id = y.fiscal_period_id
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    WHERE je.company_id = p_company_id
      AND je.status IN ('posted', 'reversed')
      AND (y.period_end < p_period_start OR je.entry_date < p_period_start)
      AND je.id IS DISTINCT FROM y.opening_entry_id
      -- NOT IN, so the pairs are looked up once and hashed. The planner cannot
      -- size them here: as NOT EXISTS it looks them up again for every line.
      AND je.id NOT IN (SELECT c.id FROM cancelled c)
      AND substr(jel.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  opening_lines AS (
    -- Each year's IB verifikat, whatever its status.
    SELECT
      jel.account_number,
      jel.debit_amount,
      jel.credit_amount,
      jel.dimensions,
      y.period_start AS year_start,
      y.points_at,
      y.closing_before_known
    FROM years y
    JOIN public.journal_entries je ON je.id = y.opening_entry_id
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    WHERE je.company_id = p_company_id
      AND substr(jel.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  virtual_closings AS (
    -- Every verifikat balances, so what a year leaves class 1-2 out of
    -- balance by is exactly the result still on its result accounts (net
    -- debit here = profit there). One line per ended year that has one, on
    -- the form's closing account; none for a form without one.
    SELECT
      a.account_number,
      CASE WHEN r.net_debit < 0 THEN -r.net_debit ELSE 0 END AS debit_amount,
      CASE WHEN r.net_debit > 0 THEN r.net_debit ELSE 0 END AS credit_amount,
      '{}'::jsonb AS dimensions,
      r.year_start
    FROM (
      SELECT n.year_start, SUM(coalesce(n.debit_amount, 0) - coalesce(n.credit_amount, 0)) AS net_debit
      FROM (
        SELECT e.year_start, e.debit_amount, e.credit_amount FROM event_lines e
        UNION ALL
        SELECT o.year_start, o.debit_amount, o.credit_amount FROM opening_lines o WHERE o.points_at
      ) n
      JOIN years y ON y.period_start = n.year_start
      WHERE y.period_end < p_period_start
      GROUP BY n.year_start
      HAVING SUM(coalesce(n.debit_amount, 0) - coalesce(n.credit_amount, 0)) <> 0
    ) r
    CROSS JOIN (
      SELECT public.result_closing_account(c.entity_type) AS account_number
      FROM public.companies c
      WHERE c.id = p_company_id
    ) a
    WHERE a.account_number IS NOT NULL
  ),
  history AS (
    -- The first year each account has a line in, the IB verifikat no year
    -- points at left out.
    SELECT h.account_number, MIN(h.year_start) AS since
    FROM (
      SELECT e.account_number, e.year_start FROM event_lines e
      UNION ALL
      SELECT v.account_number, v.year_start FROM virtual_closings v
      UNION ALL
      SELECT o.account_number, o.year_start FROM opening_lines o WHERE o.points_at
    ) h
    GROUP BY h.account_number
  ),
  opened AS (
    -- An IB verifikat its year does not point at opens the accounts nothing
    -- is on before that year. On any other it restates the balance carried
    -- in, already summed. Decided per account, never per bag. Where the
    -- closing balance before the year is known, it opens none.
    SELECT o.account_number, MIN(o.year_start) AS year_start
    FROM opening_lines o
    LEFT JOIN history h ON h.account_number = o.account_number
    WHERE NOT o.points_at
      AND NOT o.closing_before_known
      AND (h.since IS NULL OR h.since >= o.year_start)
    GROUP BY o.account_number
  )
  SELECT o.account_number, o.debit_amount, o.credit_amount, o.dimensions
  FROM opening_lines o
  LEFT JOIN opened f ON f.account_number = o.account_number AND f.year_start = o.year_start
  WHERE o.points_at OR f.account_number IS NOT NULL
  UNION ALL
  SELECT e.account_number, e.debit_amount, e.credit_amount, e.dimensions FROM event_lines e
  UNION ALL
  SELECT v.account_number, v.debit_amount, v.credit_amount, v.dimensions FROM virtual_closings v;
$$;

REVOKE ALL ON FUNCTION public.prior_opening_balance_lines(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prior_opening_balance_lines(uuid, date) TO authenticated, service_role;

COMMENT ON FUNCTION public.prior_opening_balance_lines(uuid, date) IS
  'The balance-sheet lines (with dimension bags) behind a derived opening balance, the closing balance of the year before p_period_start as that year''s own reports show it: from the latest earlier year that points at an IB verifikat of its own (prior_opening_balance_years), the lines of that verifikat, every posted and reversed verifikat booked in the years since except a pair of a verifikat and its storno inside one year, and one untagged line per ended year whose result is still on the result accounts, on the form''s closing account (2099/2010/2069). The IB verifikat of a year that does not point at it is no event of that year either, and opens the accounts nothing is on before it only where the closing balance before the year is not known. ÅRL 2 kap. 4 §.';

-- 3 ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.compute_prior_opening_balances(
  p_company_id uuid,
  p_period_start date,
  p_dimensions jsonb DEFAULT NULL
)
RETURNS TABLE (account_number text, debit numeric, credit numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
-- One company's rows: starting parallel workers costs more than it saves.
SET max_parallel_workers_per_gather TO 0
-- Planned for the company it is called with.
SET plan_cache_mode TO force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_dim_no text;
  v_code text;
  v_summary boolean := false;
  v_entry_sums boolean;
  v_min_left_out integer := public.ledger_entry_sums_min_left_out();
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF p_company_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.user_company_ids() AS c(id) WHERE c.id = p_company_id
    ) THEN
      RETURN;
    END IF;
  END IF;

  IF public.ledger_account_days_ready(p_company_id) THEN
    IF p_dimensions IS NULL THEN
      v_summary := true;
    ELSIF jsonb_typeof(p_dimensions) = 'object'
          AND (SELECT count(*) FROM jsonb_object_keys(p_dimensions)) = 1 THEN
      SELECT d.key, d.value #>> '{}' INTO v_dim_no, v_code
      FROM jsonb_each(p_dimensions) d
      WHERE jsonb_typeof(d.value) = 'string';
      v_summary := v_dim_no IS NOT NULL;
    END IF;
  END IF;

  IF NOT v_summary THEN
    RETURN QUERY
    SELECT l.account_number, SUM(l.debit_amount)::numeric, SUM(l.credit_amount)::numeric
    FROM public.prior_opening_balance_lines(p_company_id, p_period_start) l
    WHERE p_dimensions IS NULL OR l.dimensions @> p_dimensions
    GROUP BY l.account_number;
    RETURN;
  END IF;

  -- Without a filter the left-out lines can be read as the locator's sums
  -- per verifikat and account (20261201170100) once the company's are
  -- complete; left_out_lines does so when the left-out entries are many.
  v_entry_sums := p_dimensions IS NULL AND public.ledger_entry_sums_ready(p_company_id);

  RETURN QUERY
  WITH years AS MATERIALIZED (
    SELECT y.fiscal_period_id, y.period_start, y.period_end, y.opening_entry_id, y.points_at, y.closing_before_known
    FROM public.prior_opening_balance_years(p_company_id, p_period_start) y
  ),
  candidates AS MATERIALIZED (
    -- Reversed entries and posted stornos dated from the first of the years
    -- to the start: inside journal_entries_prior_excluded_idx's predicate, so
    -- they are one index range, read before anything is joined to them.
    -- pair_key is the pair a candidate can belong to: for a storno the
    -- verifikat it reverses, for a reversed verifikat that is not itself a
    -- storno its own id.
    SELECT e.id,
           e.entry_date,
           e.fiscal_period_id,
           e.reversed_by_id,
           CASE WHEN e.source_type = 'storno' THEN e.reverses_id ELSE e.id END AS pair_key
    FROM public.journal_entries e
    WHERE e.company_id = p_company_id
      AND e.entry_date >= (SELECT min(f.period_start) FROM years f)
      AND e.entry_date < p_period_start
      AND (e.status = 'reversed' OR (e.status = 'posted' AND e.source_type = 'storno'))
  ),
  named AS (
    -- Those booked and dated in one of the years, but for the year's IB
    -- verifikat, which is no event. Per pair key and year, the storno its
    -- reversed verifikat names (reversed_by_id); NULL when that verifikat is
    -- not among them. Window passes over the candidates, not a join of the
    -- CTE with itself, so no plan grows with the square of a company's
    -- stornos.
    SELECT c.id,
           y.period_start AS year_start,
           c.pair_key,
           max(c.reversed_by_id::text) FILTER (WHERE c.id = c.pair_key)
             OVER (PARTITION BY c.pair_key, y.period_start) AS named_storno
    FROM candidates c
    JOIN years y
      ON y.fiscal_period_id = c.fiscal_period_id
     AND c.entry_date BETWEEN y.period_start AND y.period_end
    WHERE c.pair_key IS NOT NULL
      AND c.id IS DISTINCT FROM y.opening_entry_id
  ),
  pairs AS (
    -- The pairs that net to zero inside one year, as on the line path: the
    -- reversed verifikat and the storno it names, which reverses it. Any
    -- other storno of the same verifikat is not its half.
    SELECT n.id,
           n.year_start,
           n.id = n.pair_key OR n.id::text = n.named_storno AS half,
           bool_or(n.id::text = n.named_storno) OVER (PARTITION BY n.pair_key, n.year_start) AS complete
    FROM named n
  ),
  left_out_entries AS MATERIALIZED (
    SELECT p.id, p.year_start
    FROM pairs p
    WHERE p.half AND p.complete
  ),
  locator AS MATERIALIZED (
    -- The company's locator rows before the start on the balance-sheet
    -- accounts: one index range, read once, and only when left_out_lines
    -- reads the sums. Nothing tells the planner how many entries are left
    -- out. Expecting a handful, it would join left_out_entries to the table
    -- by looking each entry up in its primary key, and as that key starts
    -- with the company and ends with the verifikat, each lookup reads this
    -- whole range. By company and day, not by the years: the planner cannot
    -- size a list of years it does not know, and fetches a large company's
    -- rows one at a time.
    SELECT a.journal_entry_id, a.account_number, a.debit, a.credit, a.line_count
    FROM public.ledger_account_entries a
    WHERE a.company_id = p_company_id
      AND a.entry_date < p_period_start
      AND substr(a.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  left_out_lines AS MATERIALIZED (
    -- Their lines on the balance-sheet accounts. With the locator's sums:
    -- the company's locator rows (locator above) joined by hash instead of
    -- an index probe into journal_entry_lines per verifikat, summed per
    -- account and year. That range is the company's whole locator, so the
    -- sums are read only for at least v_min_left_out left-out entries (the
    -- count is a one-time filter over the materialized entries, which skips
    -- the other branch). Otherwise, and always under a filter, which needs
    -- each line's dimensions: the lines themselves.
    SELECT a.account_number,
           e.year_start,
           sum(a.debit) AS debit,
           sum(a.credit) AS credit,
           sum(a.line_count) AS line_count,
           NULL::jsonb AS dimensions
    FROM left_out_entries e
    JOIN locator a ON a.journal_entry_id = e.id
    WHERE v_entry_sums
      AND (SELECT count(*) FROM left_out_entries) >= v_min_left_out
    GROUP BY a.account_number, e.year_start
    UNION ALL
    SELECT l.account_number,
           e.year_start,
           coalesce(l.debit_amount, 0),
           coalesce(l.credit_amount, 0),
           1,
           l.dimensions
    FROM left_out_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE (NOT v_entry_sums OR (SELECT count(*) FROM left_out_entries) < v_min_left_out)
      AND substr(l.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  opening_lines AS MATERIALIZED (
    -- Each year's IB verifikat, whatever its status, read by itself.
    -- in_sums: the year's summaries hold it too, and give it back below.
    SELECT l.account_number,
           coalesce(l.debit_amount, 0) AS debit,
           coalesce(l.credit_amount, 0) AS credit,
           l.dimensions,
           y.period_start AS year_start,
           y.points_at,
           y.closing_before_known,
           e.status IN ('posted', 'reversed')
             AND e.fiscal_period_id = y.fiscal_period_id
             AND (y.period_end < p_period_start OR e.entry_date < p_period_start) AS in_sums
    FROM years y
    JOIN public.journal_entries e ON e.id = y.opening_entry_id
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE e.company_id = p_company_id
      AND substr(l.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  account_periods AS MATERIALIZED (
    -- The company's summaries on the balance-sheet accounts, per account and
    -- the year booked in, the days before the start apart. One range, read by
    -- company for the same reason as the locator.
    SELECT d.account_number,
           d.fiscal_period_id,
           d.entry_date < p_period_start AS before_start,
           sum(d.debit) AS debit,
           sum(d.credit) AS credit,
           sum(d.line_count) AS line_count
    FROM public.ledger_account_days d
    WHERE d.company_id = p_company_id
      AND substr(d.account_number, 1, 1) BETWEEN '1' AND '2'
    GROUP BY d.account_number, d.fiscal_period_id, d.entry_date < p_period_start
  ),
  account_years AS (
    -- Those of the years, per account and year; of a year the start lies
    -- inside, the days before the start.
    SELECT p.account_number,
           y.period_start AS year_start,
           sum(p.debit) AS debit,
           sum(p.credit) AS credit,
           sum(p.line_count) AS line_count
    FROM account_periods p
    JOIN years y ON y.fiscal_period_id = p.fiscal_period_id
    WHERE y.period_end < p_period_start OR p.before_start
    GROUP BY p.account_number, y.period_start
  ),
  events AS MATERIALIZED (
    -- What the line path counts as events, per account and year: the
    -- summaries less the pairs and the year's IB verifikat.
    SELECT s.account_number, s.year_start, sum(s.debit) AS debit, sum(s.credit) AS credit
    FROM (
      SELECT a.account_number, a.year_start, a.debit, a.credit, a.line_count FROM account_years a
      UNION ALL
      SELECT x.account_number, x.year_start, -x.debit, -x.credit, -x.line_count FROM left_out_lines x
      UNION ALL
      SELECT o.account_number, o.year_start, -o.debit, -o.credit, -1 FROM opening_lines o WHERE o.in_sums
    ) s
    GROUP BY s.account_number, s.year_start
    HAVING sum(s.line_count) > 0
  ),
  dimension_events AS (
    -- The same under a filter, for all the years at once. The key starts with
    -- the company, the year, the dimension and its code, so this reads the
    -- filter's own rows year by year.
    SELECT s.account_number, sum(s.debit) AS debit, sum(s.credit) AS credit
    FROM (
      SELECT m.account_number, m.debit, m.credit, m.line_count
      FROM public.ledger_dimension_days m
      JOIN years y ON y.fiscal_period_id = m.fiscal_period_id
      WHERE m.company_id = p_company_id
        AND m.fiscal_period_id = ANY (ARRAY(SELECT f.fiscal_period_id FROM years f))
        AND m.dim_no = v_dim_no
        AND m.code = v_code
        AND (y.period_end < p_period_start OR m.entry_date < p_period_start)
        AND substr(m.account_number, 1, 1) BETWEEN '1' AND '2'
      UNION ALL
      SELECT x.account_number, -x.debit, -x.credit, -x.line_count
      FROM left_out_lines x
      WHERE x.dimensions @> p_dimensions
      UNION ALL
      SELECT o.account_number, -o.debit, -o.credit, -1
      FROM opening_lines o
      WHERE o.in_sums AND o.dimensions @> p_dimensions
    ) s
    WHERE v_dim_no IS NOT NULL
    GROUP BY s.account_number
    HAVING sum(s.line_count) > 0
  ),
  virtual_closings AS (
    -- The line path's virtual closing lines, on the same sums (all of them,
    -- before any filter).
    SELECT a.account_number,
           CASE WHEN r.net_debit < 0 THEN -r.net_debit ELSE 0 END AS debit,
           CASE WHEN r.net_debit > 0 THEN r.net_debit ELSE 0 END AS credit,
           r.year_start
    FROM (
      SELECT n.year_start, sum(n.net_debit) AS net_debit
      FROM (
        SELECT e.year_start, e.debit - e.credit AS net_debit FROM events e
        UNION ALL
        SELECT o.year_start, o.debit - o.credit FROM opening_lines o WHERE o.points_at
      ) n
      JOIN years y ON y.period_start = n.year_start
      WHERE y.period_end < p_period_start
      GROUP BY n.year_start
      HAVING sum(n.net_debit) <> 0
    ) r
    CROSS JOIN (
      SELECT public.result_closing_account(c.entity_type) AS account_number
      FROM public.companies c
      WHERE c.id = p_company_id
    ) a
    WHERE a.account_number IS NOT NULL
  ),
  history AS (
    -- As on the line path, before any filter.
    SELECT h.account_number, min(h.year_start) AS since
    FROM (
      SELECT e.account_number, e.year_start FROM events e
      UNION ALL
      SELECT v.account_number, v.year_start FROM virtual_closings v
      UNION ALL
      SELECT o.account_number, o.year_start FROM opening_lines o WHERE o.points_at
    ) h
    GROUP BY h.account_number
  ),
  opened AS (
    -- The accounts an IB verifikat its year does not point at opens: those
    -- nothing is on before that year, and none where the closing balance
    -- before the year is known.
    SELECT o.account_number, min(o.year_start) AS year_start
    FROM opening_lines o
    LEFT JOIN history h ON h.account_number = o.account_number
    WHERE NOT o.points_at
      AND NOT o.closing_before_known
      AND (h.since IS NULL OR h.since >= o.year_start)
    GROUP BY o.account_number
  )
  SELECT u.account_number, sum(u.debit)::numeric, sum(u.credit)::numeric
  FROM (
    SELECT o.account_number, o.debit, o.credit
    FROM opening_lines o
    LEFT JOIN opened f ON f.account_number = o.account_number AND f.year_start = o.year_start
    WHERE (o.points_at OR f.account_number IS NOT NULL)
      AND (p_dimensions IS NULL OR o.dimensions @> p_dimensions)
    UNION ALL
    SELECT e.account_number, e.debit, e.credit FROM events e WHERE p_dimensions IS NULL
    UNION ALL
    SELECT m.account_number, m.debit, m.credit FROM dimension_events m
    UNION ALL
    -- Untagged, as on the line path: a filter never matches them.
    SELECT v.account_number, v.debit, v.credit FROM virtual_closings v WHERE p_dimensions IS NULL
  ) u
  GROUP BY u.account_number;
END;
$$;

REVOKE ALL ON FUNCTION public.compute_prior_opening_balances(uuid, date, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_prior_opening_balances(uuid, date, jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.compute_prior_opening_balances(uuid, date, jsonb) IS
  'What a fiscal year without an IB verifikat of its own opens on, per balance-sheet account: the closing balance of the year before p_period_start as that year''s own reports show it, its result carried to the form''s closing account (ÅRL 2 kap. 4 §). Read from the latest earlier year that points at an IB verifikat of its own (prior_opening_balance_years). p_dimensions scopes it to lines whose bag contains the filter, e.g. {"6":"P1"}: a project''s opening balance. Issue #3313. Reads ledger_account_days / ledger_dimension_days once the company is built and the filter is at most one value; the same rows as prior_opening_balance_lines.';

NOTIFY pgrst, 'reload schema';
