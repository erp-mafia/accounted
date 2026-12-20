-- companies_with_dividend_decisions(p_from, p_to, p_decided_from,
-- p_not_events): the companies whose ledger decides a dividend between two
-- days, inclusive: a posted verifikat crediting 2898 (Outtagen
-- vinstutdelning) that debits one of the accounts given (the fritt eget
-- kapital a dividend is decided from) and is of none of the sources given
-- (a storno, an opening balance, a year-end entry). A dividend is income the
-- year it can be drawn (IL 42 kap. 12 §), normally the stämma's day, so a
-- dividend decided in December and paid out in January, or never, has no
-- payout in its own year: companies_with_dividend_payouts does not name it.
-- The daily deadline run reads both to raise the KU31 reminder
-- (src/lib/bolaget/capital/deadlines.ts, raiseLedgerKu31Deadlines).
--
-- The two lists come from the application (DECIDED_FROM_ACCOUNTS in
-- dividends.ts, NOT_AN_EVENT_SOURCES in steps.ts), so the rule has one home.
-- A new function beside companies_with_dividend_payouts, which is left as it
-- is: the code production runs calls it until this deploys.
--
-- The read starts from the 2898 lines (idx_journal_entry_lines_account) and
-- joins each line's verifikat by its key, across companies: service_role
-- only, like companies_with_dividend_payouts.
--
-- pg-test: tests/pg/companies-with-dividend-decisions.pg.test.ts

CREATE FUNCTION public.companies_with_dividend_decisions(p_from date, p_to date, p_decided_from text[], p_not_events text[])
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
    AND l.credit_amount > 0
    AND e.status = 'posted'
    AND e.source_type <> ALL (p_not_events)
    AND e.entry_date BETWEEN p_from AND p_to
    AND EXISTS (
      SELECT 1
      FROM public.journal_entry_lines d
      WHERE d.journal_entry_id = e.id
        AND d.account_number = ANY (p_decided_from)
        AND d.debit_amount > 0
    )
$$;

COMMENT ON FUNCTION public.companies_with_dividend_decisions(date, date, text[], text[]) IS
  'Companies with a posted verifikat crediting 2898 and debiting one of p_decided_from between two days (inclusive), of no source in p_not_events. service_role only.';

REVOKE ALL ON FUNCTION public.companies_with_dividend_decisions(date, date, text[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.companies_with_dividend_decisions(date, date, text[], text[]) TO service_role;
