-- result_closing_entry_ids: the entries of the closing day come from the
-- index again, for a signed-in user too.
--
-- 20261219153000 let the resultatavslut of a year ending 29 February be dated
-- the 28th, and wrote the day test as
--   e.entry_date = ANY (CASE WHEN extract(...) ... END).
-- For the owner of the tables that can be an index condition. For a signed-in
-- user it never is: journal_entries has row level security, extract() is not
-- leakproof, and Postgres checks a condition that calls such a function only
-- after the policy, row by row. Every call read all entries of the year to
-- find those of its last day. Every report without the year-end entries makes
-- the call (Resultaträkning, Resultatrapport, KPI, the dimension reports,
-- INK2, the årsredovisning), so they grew with the year's size.
--
-- Now the closing day and the day before it are two rows, the second kept only
-- for a year ending 29 February, and the entries are joined on
-- entry_date = day. Date equality is leakproof, so it is an index condition
-- under the policy as well. Two rows and not the array unnested: the planner
-- takes an array it cannot see into for ten days, and reads the whole year
-- instead when other companies' years are small. The rule is the same, so are
-- the entries it names: only the join changes. The rest is the body of
-- 20261219153000 (identical to prod, md5 checked 2026-12-23).
--
-- pg-test: tests/pg/result-closing-entries-read-the-closing-day.pg.test.ts

CREATE OR REPLACE FUNCTION public.result_closing_entry_ids(
  p_company_id uuid,
  p_fiscal_period_id uuid
)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT COALESCE(array_agg(x.id ORDER BY x.id), '{}'::uuid[])
  FROM (
    SELECT e.id
    FROM public.fiscal_periods fp
    JOIN public.journal_entries e ON e.id = fp.closing_entry_id
    WHERE fp.id = p_fiscal_period_id
      AND fp.company_id = p_company_id
      AND e.company_id = p_company_id
      AND e.status = 'posted'
    UNION
    SELECT e.id
    FROM public.fiscal_periods fp
    -- The days a closing can be on, as rows. Under row level security a test
    -- of entry_date that calls extract() is no index condition;
    -- entry_date = day is.
    CROSS JOIN LATERAL (VALUES (fp.period_end), (fp.period_end - 1)) AS closing_day(day)
    JOIN public.journal_entries e
      ON e.fiscal_period_id = fp.id
     AND e.company_id = fp.company_id
     AND e.entry_date = closing_day.day
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE fp.id = p_fiscal_period_id
      AND fp.company_id = p_company_id
      AND (closing_day.day = fp.period_end
           OR (extract(month FROM fp.period_end) = 2 AND extract(day FROM fp.period_end) = 29))
      AND e.status = 'posted'
      AND e.reverses_id IS NULL
    GROUP BY e.id
    HAVING bool_and(
             (l.account_number >= '3' AND l.account_number < '9')
             OR l.account_number IN ('2099', '2019', '2069')
           )
       AND bool_or(l.account_number IN ('2099', '2019', '2069'))
       AND bool_or(l.account_number >= '3' AND l.account_number < '9')
  ) x;
$$;

REVOKE ALL ON FUNCTION public.result_closing_entry_ids(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.result_closing_entry_ids(uuid, uuid) TO authenticated, service_role;
