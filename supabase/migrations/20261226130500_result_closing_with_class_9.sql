-- result_closing_entry_ids: a resultatavslut may close class 9 as well.
--
-- A source system that counts class 9 (internredovisning) in årets resultat
-- closes it with the result accounts, in the same verifikat: 3001, 4010, 9010
-- and 9091 against 2099. An SIE import can keep class 9 on its own accounts,
-- and that verifikat was then not recognised, since every line had to be on
-- classes 3-8 or on 2099/2019/2069. The year's Resultaträkning, Resultatrapport,
-- INK2 and årsredovisning read the result accounts after it: 0 kr on every row.
--
-- A line on class 9 is now allowed beside those. It makes no verifikat a
-- closing: one line on classes 3-8 and one on the equity account are still
-- required.
--
-- 2999 OBS-konto, where an import puts class 9 unless a person chose its own
-- accounts, is not allowed. It is a balance account that also holds what else
-- is unresolved, and what a verifikat clears on it says nothing of a closing.
--
-- A verifikat without a line on class 9 is read as before. The rest is the
-- body of 20261223101500.
--
-- pg-test: tests/pg/result-closing-with-class-9.pg.test.ts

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
             OR l.account_number ~ '^9[0-9]{3}$'
             OR l.account_number IN ('2099', '2019', '2069')
           )
       AND bool_or(l.account_number IN ('2099', '2019', '2069'))
       AND bool_or(l.account_number >= '3' AND l.account_number < '9')
  ) x;
$$;

REVOKE ALL ON FUNCTION public.result_closing_entry_ids(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.result_closing_entry_ids(uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.result_closing_entry_ids(uuid, uuid) IS
  'Posted entries that moved the period''s result into equity: the linked closing entry plus any resultatavslut booked elsewhere (last day, and the 28th in a year ending 29 February; result accounts, and class 9 with them, against 2099/2019/2069 only). The set ''exclude-final'' drops.';
