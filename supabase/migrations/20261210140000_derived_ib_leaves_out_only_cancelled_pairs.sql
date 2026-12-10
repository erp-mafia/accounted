-- A derived opening balance leaves out a storno only together with the
-- verifikat it cancels.
--
-- What happened. A fiscal year without a linked IB verifikat opens on
-- balances derived from the verifikat before it: compute_prior_opening_balances
-- (the summaries less the left-out lines) and its line path
-- prior_opening_balance_lines. Both left out every reversed verifikat and
-- every storno dated before the start, so that a cancelled verifikat and its
-- storno count nowhere. The trial balance of each year counts every posted
-- and reversed verifikat of the year (get_trial_balance_aggregates), so the
-- two agree only when both halves of a pair lie before the start. Two shapes
-- that the app writes do not:
--
--   * A verifikat in a locked or closed year is corrected by a storno and a
--     corrected verifikat in the first open period (correctEntry with
--     inFirstOpenPeriodWhenLocked, the correction door of the app, v1 and the
--     MCP). Nothing is written to the original: it stays posted. The storno
--     was left out and the original counted, so every later year that opens
--     on derived balances kept the cancelled original: a bank account opened
--     short by the corrected amount, and 2099 took the difference.
--   * A storno of a storno books the original again. All three were left
--     out, where the year's trial balance counts the original once.
--
-- What changes. Both paths count what the trial balances of the years before
-- the start count, every posted and reversed verifikat, and leave out only a
-- pair that nets to zero: a reversed verifikat that is not itself a storno
-- and the storno it names (reversed_by_id and reverses_id), both dated before
-- the start. Such a pair still leaves its account without history, so an IB
-- verifikat after it counts, as before. A storno moved out of a locked year
-- and its posted original, a storno of a storno and a pair split by the
-- start count in the year each is dated in. On the summary path both halves
-- of a pair are in journal_entries_prior_excluded_idx's range, so the left-out
-- entries are still read from one index range of the company, and the pairs
-- are found by window passes over it rather than by joining it to itself.
--
-- Function bodies are restated from their newest definitions
-- (prior_opening_balance_lines 20261025120000, compute_prior_opening_balances
-- 20261201170100; both identical to production, md5 checked 2026-12-10) with
-- only the change above. Signatures, SECURITY DEFINER and INVOKER, the SET
-- clauses, owners and grants are unchanged (CREATE OR REPLACE keeps them; the
-- grants are restated as those migrations state them).
--
-- pg-test: tests/pg/derived-ib-storno-pairs.pg.test.ts (judged against the
-- previous year's trial balance) and
-- tests/pg/prior-opening-balances-summaries.pg.test.ts (the two paths equal).

-- 1 ---------------------------------------------------------------------------

-- Body of 20261025120000 except for the cancelled pairs (cancelled,
-- history_lines).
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
  WITH cancelled AS (
    -- The pairs that net to zero before the start: a reversed verifikat that
    -- is not itself a storno and the storno it names, both dated before it.
    -- Their year's trial balance counts both; here neither counts, so the
    -- pair leaves its account without history. Every other storno and
    -- reversed verifikat counts in the year it is dated in, as that year's
    -- trial balance counts it: a storno moved out of a locked year (its
    -- original stays posted), a storno of a storno (it books the original
    -- again) and a pair split by the start.
    SELECT x.id
    FROM public.journal_entries o
    JOIN public.journal_entries s ON s.id = o.reversed_by_id AND s.reverses_id = o.id
    CROSS JOIN LATERAL (VALUES (o.id), (s.id)) AS x(id)
    WHERE o.company_id = p_company_id
      AND o.status = 'reversed'
      AND o.source_type <> 'storno'
      AND o.entry_date < p_period_start
      AND s.company_id = p_company_id
      AND s.status IN ('posted', 'reversed')
      AND s.source_type = 'storno'
      AND s.entry_date < p_period_start
  ),
  ib_entries AS (
    -- The IB verifikat: tagged opening_balance and dated on the first day of
    -- its own fiscal year. One tagged on any other day (marked as IB in bank
    -- reconciliation before 20261006121003) is ordinary history below.
    SELECT je.id, je.entry_date, je.created_at
    FROM public.journal_entries je
    JOIN public.fiscal_periods fp ON fp.id = je.fiscal_period_id
    WHERE je.company_id = p_company_id
      AND je.status = 'posted'
      AND je.entry_date < p_period_start
      AND je.source_type = 'opening_balance'
      AND je.entry_date = fp.period_start
  ),
  ib_lines_ranked AS (
    -- Currently-effective IB lines only: a reversed IB verifikat is not one
    -- (ib_entries reads posted ones).
    -- DENSE_RANK: every line of the earliest IB entry for the account.
    SELECT
      jel.account_number,
      jel.debit_amount,
      jel.credit_amount,
      jel.dimensions,
      ie.entry_date,
      DENSE_RANK() OVER (
        PARTITION BY jel.account_number
        ORDER BY ie.entry_date ASC, ie.created_at ASC, ie.id ASC
      ) AS rnk
    FROM ib_entries ie
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = ie.id
    WHERE substr(jel.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  earliest_ib AS (
    SELECT r.account_number, r.debit_amount, r.credit_amount, r.dimensions, r.entry_date
    FROM ib_lines_ranked r
    WHERE r.rnk = 1
  ),
  history_lines AS (
    -- Every posted and reversed line that is neither an IB verifikat's nor
    -- one of a cancelled pair's: what the trial balances of the years before
    -- the start count.
    SELECT
      jel.account_number,
      jel.debit_amount,
      jel.credit_amount,
      jel.dimensions,
      je.entry_date
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    WHERE je.company_id = p_company_id
      AND je.status IN ('posted', 'reversed')
      AND je.entry_date < p_period_start
      AND NOT EXISTS (SELECT 1 FROM ib_entries ie WHERE ie.id = je.id)
      AND NOT EXISTS (SELECT 1 FROM cancelled c WHERE c.id = je.id)
      AND substr(jel.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  ended_years AS (
    -- Every fiscal year that ended before the requested start, with the end
    -- of the year before it: a line belongs to the year whose
    -- (previous_end, period_end] range holds its date.
    SELECT
      fp.period_end,
      LAG(fp.period_end) OVER (ORDER BY fp.period_end) AS previous_end
    FROM public.fiscal_periods fp
    WHERE fp.company_id = p_company_id
      AND fp.period_end < p_period_start
  ),
  virtual_closings AS (
    -- Every one of these entries balances, so what a year's lines leave
    -- class 1-2 out of balance by is exactly the result still on its result
    -- accounts (net debit here = profit there). One line per ended year that
    -- has one, on the form's closing account; none for a form without one.
    SELECT
      a.account_number,
      CASE WHEN y.net_debit < 0 THEN -y.net_debit ELSE 0 END AS debit_amount,
      CASE WHEN y.net_debit > 0 THEN y.net_debit ELSE 0 END AS credit_amount,
      '{}'::jsonb AS dimensions,
      y.period_end AS entry_date
    FROM (
      SELECT ey.period_end, SUM(d.net_debit) AS net_debit
      FROM ended_years ey
      JOIN (
        SELECT h.entry_date, SUM(coalesce(h.debit_amount, 0) - coalesce(h.credit_amount, 0)) AS net_debit
        FROM history_lines h
        GROUP BY h.entry_date
      ) d
        ON d.entry_date <= ey.period_end
       AND (ey.previous_end IS NULL OR d.entry_date > ey.previous_end)
      GROUP BY ey.period_end
      HAVING SUM(d.net_debit) <> 0
    ) y
    CROSS JOIN (
      SELECT public.result_closing_account(c.entity_type) AS account_number
      FROM public.companies c
      WHERE c.id = p_company_id
    ) a
    WHERE a.account_number IS NOT NULL
  ),
  non_ib_lines AS (
    -- The virtual closings count as activity on their day, as a booked
    -- closing would.
    SELECT h.account_number, h.debit_amount, h.credit_amount, h.dimensions, h.entry_date
    FROM history_lines h
    UNION ALL
    SELECT v.account_number, v.debit_amount, v.credit_amount, v.dimensions, v.entry_date
    FROM virtual_closings v
  ),
  effective_ib AS (
    -- Keep the earliest IB for an account only if no non-IB activity
    -- predates it. A later-year IB for an account with prior-year
    -- transactions is a restatement of the prior UB, already summed in
    -- non_ib_lines. Decided per account, never per bag.
    SELECT eib.account_number, eib.debit_amount, eib.credit_amount, eib.dimensions
    FROM earliest_ib eib
    WHERE NOT EXISTS (
      SELECT 1
      FROM non_ib_lines nil
      WHERE nil.account_number = eib.account_number
        AND nil.entry_date < eib.entry_date
    )
  )
  SELECT e.account_number, e.debit_amount, e.credit_amount, e.dimensions FROM effective_ib e
  UNION ALL
  SELECT n.account_number, n.debit_amount, n.credit_amount, n.dimensions FROM non_ib_lines n;
$$;

REVOKE ALL ON FUNCTION public.prior_opening_balance_lines(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prior_opening_balance_lines(uuid, date) TO authenticated, service_role;

COMMENT ON FUNCTION public.prior_opening_balance_lines(uuid, date) IS
  'Effective prior balance-sheet lines (with dimension bags) behind a derived IB: every line of the earliest posted IB entry per account unless non-IB activity predates it, plus every posted and reversed non-IB line before p_period_start except a reversed verifikat (not itself a storno) and the storno it names when both are dated before it, plus one untagged line per ended year whose result is still on the result accounts, on the form''s closing account (2099/2010/2069). An IB entry is tagged opening_balance and dated on the first day of its fiscal year; one tagged on any other day is ordinary history. Issues #3313, 2026-10-24, 2026-10-25, 2026-12-10.';

-- 2 ---------------------------------------------------------------------------

-- Body of 20261201170100 except for which entries the sum leaves out
-- (candidates, left_out_entries).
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
  WITH candidates AS MATERIALIZED (
    -- Reversed entries, posted stornos and IB verifikat before the period:
    -- journal_entries_prior_excluded_idx's predicate, so the company's
    -- candidates are one index range. pair_key is the pair a candidate can
    -- belong to: for a storno the verifikat it reverses, for a reversed
    -- verifikat that is not itself a storno its own id.
    SELECT e.id,
           e.entry_date,
           e.created_at,
           e.status,
           e.source_type,
           e.fiscal_period_id,
           e.reversed_by_id,
           CASE WHEN e.source_type = 'storno' THEN e.reverses_id
                WHEN e.status = 'reversed' THEN e.id
           END AS pair_key
    FROM public.journal_entries e
    WHERE e.company_id = p_company_id
      AND e.entry_date < p_period_start
      AND (e.status = 'reversed'
           OR (e.status = 'posted' AND e.source_type = ANY (ARRAY['storno', 'opening_balance'])))
  ),
  named AS (
    -- Per pair key, the storno its reversed verifikat names (reversed_by_id);
    -- NULL when that verifikat is not among the candidates. Window passes
    -- over the candidates, not a join of the CTE with itself, so no plan
    -- grows with the square of a company's stornos.
    SELECT c.id,
           c.entry_date,
           c.created_at,
           c.pair_key,
           max(c.reversed_by_id::text) FILTER (WHERE c.id = c.pair_key)
             OVER (PARTITION BY c.pair_key) AS named_storno
    FROM candidates c
    WHERE c.pair_key IS NOT NULL
  ),
  pairs AS (
    -- The pairs that net to zero, as on the line path: the reversed
    -- verifikat and the storno it names, which reverses it, both before the
    -- period. Any other storno of the same verifikat is not its half.
    SELECT n.id,
           n.entry_date,
           n.created_at,
           n.id = n.pair_key OR n.id::text = n.named_storno AS half,
           bool_or(n.id::text = n.named_storno) OVER (PARTITION BY n.pair_key) AS complete
    FROM named n
  ),
  left_out_entries AS MATERIALIZED (
    -- The counted entries before the period that the sum leaves out, as on
    -- the line path: IB verifikat, dated on the first day of their own
    -- fiscal year (an entry tagged opening_balance on any other day stays in
    -- the sums), and both halves of each pair. Every other storno and
    -- reversed verifikat stays in the sums, as the trial balance of its year
    -- counts it: a storno moved out of a locked year (its original stays
    -- posted), a storno of a storno and a pair split by the start.
    SELECT c.id, c.entry_date, c.created_at, true AS is_ib
    FROM candidates c
    WHERE c.status = 'posted'
      AND c.source_type = 'opening_balance'
      AND EXISTS (SELECT 1 FROM public.fiscal_periods fp
                  WHERE fp.id = c.fiscal_period_id AND fp.period_start = c.entry_date)
    UNION ALL
    SELECT p.id, p.entry_date, p.created_at, false
    FROM pairs p
    WHERE p.half AND p.complete
  ),
  left_out_lines AS MATERIALIZED (
    -- Their lines on the balance-sheet accounts. With the locator's sums:
    -- the company's locator rows (one index range) joined by hash instead of
    -- an index probe into journal_entry_lines per verifikat, summed per
    -- account and day; an IB verifikat keeps its own row, which earliest_ib
    -- ranks. That range is the company's whole locator, so the sums are
    -- read only for at least v_min_left_out left-out entries (the count is
    -- a one-time filter over the materialized entries, which skips the
    -- other branch). Otherwise, and always under a filter, which needs each
    -- line's dimensions: the lines themselves.
    SELECT a.account_number,
           sum(a.debit) AS debit,
           sum(a.credit) AS credit,
           sum(a.line_count) AS line_count,
           NULL::jsonb AS dimensions,
           CASE WHEN e.is_ib THEN e.id END AS entry_id,
           e.entry_date,
           CASE WHEN e.is_ib THEN e.created_at END AS created_at,
           e.is_ib
    FROM left_out_entries e
    JOIN public.ledger_account_entries a
      ON a.company_id = p_company_id
     AND a.journal_entry_id = e.id
    WHERE v_entry_sums
      AND (SELECT count(*) FROM left_out_entries) >= v_min_left_out
      AND a.entry_date < p_period_start
      AND substr(a.account_number, 1, 1) BETWEEN '1' AND '2'
    GROUP BY a.account_number, e.entry_date, e.is_ib,
             CASE WHEN e.is_ib THEN e.id END,
             CASE WHEN e.is_ib THEN e.created_at END
    UNION ALL
    SELECT l.account_number,
           coalesce(l.debit_amount, 0),
           coalesce(l.credit_amount, 0),
           1,
           l.dimensions,
           e.id,
           e.entry_date,
           e.created_at,
           e.is_ib
    FROM left_out_entries e
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE (NOT v_entry_sums OR (SELECT count(*) FROM left_out_entries) < v_min_left_out)
      AND substr(l.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  earliest_ib AS (
    -- Every line of the earliest posted IB verifikat per account.
    SELECT r.account_number, r.debit, r.credit, r.dimensions, r.entry_date
    FROM (
      SELECT x.account_number, x.debit, x.credit, x.dimensions, x.entry_date,
             dense_rank() OVER (PARTITION BY x.account_number
                                ORDER BY x.entry_date, x.created_at, x.entry_id) AS rnk
      FROM left_out_lines x
      WHERE x.is_ib
    ) r
    WHERE r.rnk = 1
  ),
  ib_day AS (
    SELECT DISTINCT i.account_number, i.entry_date FROM earliest_ib i
  ),
  class12_days AS MATERIALIZED (
    -- The summaries before the period on the balance-sheet accounts.
    SELECT d.account_number, d.entry_date, d.debit, d.credit, d.line_count
    FROM public.ledger_account_days d
    WHERE d.company_id = p_company_id
      AND d.entry_date < p_period_start
      AND substr(d.account_number, 1, 1) BETWEEN '1' AND '2'
  ),
  account_days AS (
    -- The summaries before the period per account, and for an account with
    -- an IB verifikat how many of its lines come before that day.
    SELECT d.account_number,
           sum(d.debit) AS debit,
           sum(d.credit) AS credit,
           sum(d.line_count) AS line_count,
           coalesce(sum(d.line_count) FILTER (WHERE d.entry_date < b.entry_date), 0) AS before_ib
    FROM class12_days d
    LEFT JOIN ib_day b ON b.account_number = d.account_number
    GROUP BY d.account_number
  ),
  dimension_days AS (
    SELECT m.account_number, sum(m.debit) AS debit, sum(m.credit) AS credit, sum(m.line_count) AS line_count
    FROM public.ledger_dimension_days m
    WHERE v_dim_no IS NOT NULL
      AND m.company_id = p_company_id
      AND m.dim_no = v_dim_no
      AND m.code = v_code
      AND m.entry_date < p_period_start
      AND substr(m.account_number, 1, 1) BETWEEN '1' AND '2'
    GROUP BY m.account_number
  ),
  counted AS (
    SELECT a.account_number, a.debit, a.credit, a.line_count FROM account_days a WHERE v_dim_no IS NULL
    UNION ALL
    SELECT m.account_number, m.debit, m.credit, m.line_count FROM dimension_days m
  ),
  left_out AS (
    SELECT x.account_number, sum(x.debit) AS debit, sum(x.credit) AS credit, sum(x.line_count) AS line_count
    FROM left_out_lines x
    WHERE p_dimensions IS NULL OR x.dimensions @> p_dimensions
    GROUP BY x.account_number
  ),
  left_out_before_ib AS (
    SELECT x.account_number, sum(x.line_count) AS line_count
    FROM left_out_lines x
    JOIN ib_day b ON b.account_number = x.account_number
    WHERE x.entry_date < b.entry_date
    GROUP BY x.account_number
  ),
  ended_years AS (
    -- As on the line path: a day belongs to the year whose
    -- (previous_end, period_end] range holds it.
    SELECT fp.period_end,
           lag(fp.period_end) OVER (ORDER BY fp.period_end) AS previous_end
    FROM public.fiscal_periods fp
    WHERE fp.company_id = p_company_id
      AND fp.period_end < p_period_start
  ),
  history_days AS (
    -- The counted history's net debit per day (all of it, before any
    -- filter): the summary days less the left-out lines.
    SELECT h.entry_date, sum(h.net_debit) AS net_debit
    FROM (
      SELECT d.entry_date, d.debit - d.credit AS net_debit FROM class12_days d
      UNION ALL
      SELECT x.entry_date, x.credit - x.debit FROM left_out_lines x
    ) h
    GROUP BY h.entry_date
  ),
  virtual_closings AS (
    -- The line path's virtual closing lines, on the same sums.
    SELECT a.account_number,
           CASE WHEN y.net_debit < 0 THEN -y.net_debit ELSE 0 END AS debit,
           CASE WHEN y.net_debit > 0 THEN y.net_debit ELSE 0 END AS credit,
           y.period_end AS entry_date
    FROM (
      SELECT ey.period_end, sum(h.net_debit) AS net_debit
      FROM ended_years ey
      JOIN history_days h
        ON h.entry_date <= ey.period_end
       AND (ey.previous_end IS NULL OR h.entry_date > ey.previous_end)
      GROUP BY ey.period_end
      HAVING sum(h.net_debit) <> 0
    ) y
    CROSS JOIN (
      SELECT public.result_closing_account(c.entity_type) AS account_number
      FROM public.companies c
      WHERE c.id = p_company_id
    ) a
    WHERE a.account_number IS NOT NULL
  ),
  virtual_before_ib AS (
    SELECT v.account_number, count(*) AS line_count
    FROM virtual_closings v
    JOIN ib_day b ON b.account_number = v.account_number
    WHERE v.entry_date < b.entry_date
    GROUP BY v.account_number
  ),
  effective_ib AS (
    -- The earliest IB counts for an account with no counted line before it,
    -- a virtual closing included (decided before the filter, as on the line
    -- path).
    SELECT i.account_number, i.debit, i.credit
    FROM earliest_ib i
    LEFT JOIN account_days a ON a.account_number = i.account_number
    LEFT JOIN left_out_before_ib o ON o.account_number = i.account_number
    LEFT JOIN virtual_before_ib vb ON vb.account_number = i.account_number
    WHERE coalesce(a.before_ib, 0) - coalesce(o.line_count, 0) + coalesce(vb.line_count, 0) = 0
      AND (p_dimensions IS NULL OR i.dimensions @> p_dimensions)
  ),
  prior_lines AS (
    SELECT c.account_number,
           c.debit - coalesce(o.debit, 0) AS debit,
           c.credit - coalesce(o.credit, 0) AS credit
    FROM counted c
    LEFT JOIN left_out o ON o.account_number = c.account_number
    WHERE c.line_count - coalesce(o.line_count, 0) > 0
  )
  SELECT u.account_number, sum(u.debit)::numeric, sum(u.credit)::numeric
  FROM (
    SELECT p.account_number, p.debit, p.credit FROM prior_lines p
    UNION ALL
    SELECT e.account_number, e.debit, e.credit FROM effective_ib e
    UNION ALL
    -- Untagged, as on the line path: a filter never matches them.
    SELECT v.account_number, v.debit, v.credit FROM virtual_closings v WHERE p_dimensions IS NULL
  ) u
  GROUP BY u.account_number;
END;
$$;

REVOKE ALL ON FUNCTION public.compute_prior_opening_balances(uuid, date, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_prior_opening_balances(uuid, date, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
