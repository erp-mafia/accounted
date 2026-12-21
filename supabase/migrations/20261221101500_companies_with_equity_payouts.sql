-- companies_with_equity_payouts(p_from, p_to, p_paid_from, p_decided_from,
-- p_not_events): the companies whose ledger pays from eget kapital between
-- two days, inclusive, with no 2898 (Outtagen vinstutdelning) between the
-- decision and the payout: a posted verifikat that debits one of the accounts
-- paid from (2091, 2098), credits an account that is neither one of the fritt
-- eget kapital accounts given nor 2898 (the bank, the owner's loan account),
-- and is of none of the sources given (a storno, an opening balance, a
-- year-end entry). Such a payout can be a vinstutdelning, which the company
-- reports on KU31 however it was booked (SFL 19 kap. 1 och 3 §§), so the
-- daily deadline run reads it beside companies_with_dividend_payouts and
-- companies_with_dividend_decisions, which see only 2898
-- (src/lib/bolaget/capital/deadlines.ts, raiseLedgerKu31Deadlines). A move
-- inside fritt eget kapital (a resultatdisposition, D 2098 / K 2091) is left
-- out here. What else it names (a fondemission, D 2091 / K 2081) the year
-- check in the application turns down (ku31YearHasDividend).
--
-- The three lists come from the application (EQUITY_PAYOUT_ACCOUNTS and
-- DECIDED_FROM_ACCOUNTS in dividends.ts, NOT_AN_EVENT_SOURCES in steps.ts),
-- so the rule has one home. A new function beside the two others, which are
-- left as they are: the code production runs calls them until this deploys.
--
-- The read starts from the lines on the accounts paid from
-- (idx_journal_entry_lines_account) and joins each line's verifikat by its
-- key, across companies: service_role only, like the two others.
--
-- pg-test: tests/pg/companies-with-equity-payouts.pg.test.ts

CREATE FUNCTION public.companies_with_equity_payouts(p_from date, p_to date, p_paid_from text[], p_decided_from text[], p_not_events text[])
RETURNS TABLE (company_id uuid)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT DISTINCT e.company_id
  FROM public.journal_entry_lines l
  JOIN public.journal_entries e ON e.id = l.journal_entry_id
  WHERE l.account_number = ANY (p_paid_from)
    AND l.debit_amount > 0
    AND e.status = 'posted'
    AND e.source_type <> ALL (p_not_events)
    AND e.entry_date BETWEEN p_from AND p_to
    AND EXISTS (
      SELECT 1
      FROM public.journal_entry_lines c
      WHERE c.journal_entry_id = e.id
        AND c.credit_amount > 0
        AND c.account_number <> '2898'
        AND c.account_number <> ALL (p_decided_from)
    )
$$;

COMMENT ON FUNCTION public.companies_with_equity_payouts(date, date, text[], text[], text[]) IS
  'Companies with a posted verifikat debiting one of p_paid_from and crediting an account outside p_decided_from and 2898 between two days (inclusive), of no source in p_not_events. service_role only.';

REVOKE ALL ON FUNCTION public.companies_with_equity_payouts(date, date, text[], text[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.companies_with_equity_payouts(date, date, text[], text[], text[]) TO service_role;
