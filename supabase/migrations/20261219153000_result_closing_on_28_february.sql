-- result_closing_entry_ids: the resultatavslut of a year that ends on
-- 29 February can be dated the 28th.
--
-- The set recognises a resultatavslut booked outside our own year-end run by
-- shape and by date: on the period's last day. Some source systems end every
-- year on 28 February, leap year or not, and date the closing then. The SIE
-- import reads such a file's year as ending on the 29th (a räkenskapsår ends
-- on the last day of a month, BFL 3 kap. 1 §), so its closing lies a day
-- before period_end and was read as ordinary activity: every result account
-- it zeroes then shows 0 kr in the statutory income statement.
--
-- Only the date test changes: in a year ending 29 February an entry dated the
-- 28th is also read, and must still have the shape. The rest is the body of
-- migration 20260924202408 (identical to prod, md5 checked 2026-12-19). The
-- import's port of the day rule is isResultClosingDay in
-- src/lib/import/sie-import.ts.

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
    JOIN public.journal_entries e
      ON e.fiscal_period_id = fp.id
     AND e.company_id = fp.company_id
     -- = ANY keeps the (company_id, entry_date) index usable.
     AND e.entry_date = ANY (
           CASE
             WHEN extract(month FROM fp.period_end) = 2 AND extract(day FROM fp.period_end) = 29
               THEN ARRAY[fp.period_end, fp.period_end - 1]
             ELSE ARRAY[fp.period_end]
           END)
    JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
    WHERE fp.id = p_fiscal_period_id
      AND fp.company_id = p_company_id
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

COMMENT ON FUNCTION public.result_closing_entry_ids(uuid, uuid) IS
  'Posted entries that moved the period''s result into equity: the linked closing entry plus any resultatavslut booked elsewhere (last day, and the 28th in a year ending 29 February; result accounts against 2099/2019/2069 only). The set ''exclude-final'' drops.';
