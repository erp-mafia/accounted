-- companies_with_dividend_payouts(p_from, p_to): the companies whose ledger
-- pays a dividend between two days, inclusive: a posted verifikat that is
-- not a storno and debits 2898 (Outtagen vinstutdelning). The daily
-- deadline run reads it to raise the KU31 reminder for a dividend paid
-- before it was in the dividend register (src/lib/bolaget/capital/
-- deadlines.ts, raiseLedgerKu31Deadlines).
--
-- The read starts from the 2898 lines (idx_journal_entry_lines_account) and
-- joins each line's verifikat by its key, across companies: service_role
-- only.
--
-- pg-test: tests/pg/companies-with-dividend-payouts.pg.test.ts

CREATE FUNCTION public.companies_with_dividend_payouts(p_from date, p_to date)
RETURNS TABLE (company_id uuid)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT DISTINCT e.company_id
  FROM public.journal_entry_lines l
  JOIN public.journal_entries e ON e.id = l.journal_entry_id
  WHERE l.account_number = '2898'
    AND l.debit_amount > 0
    AND e.status = 'posted'
    AND e.source_type <> 'storno'
    AND e.entry_date BETWEEN p_from AND p_to
$$;

COMMENT ON FUNCTION public.companies_with_dividend_payouts(date, date) IS
  'Companies with a posted, non-storno verifikat debiting 2898 between two days (inclusive). service_role only.';

REVOKE ALL ON FUNCTION public.companies_with_dividend_payouts(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.companies_with_dividend_payouts(date, date) TO service_role;
