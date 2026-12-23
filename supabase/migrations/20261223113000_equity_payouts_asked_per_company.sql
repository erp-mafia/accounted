-- The KU31 reminders' read of payouts from eget kapital, asked for a number of
-- companies at a time.
--
-- What happened. companies_with_equity_payouts (20261221101500) answers for
-- every company in one statement. A journal entry line carries neither its
-- company nor its date, so the statement starts from every line anyone ever
-- booked on 2091 or 2098 and looks up the verifikat of each to learn whose it
-- is and when. On a full database that passes the statement timeout, so the
-- daily run has raised no KU31 reminder since. Its two siblings start from
-- the lines on 2898, which are few.
--
-- What changes. companies_with_equity_payouts_among is given the companies to
-- ask about. For each it reads the rows on those accounts between the days
-- from the locator (ledger_account_entries, whose key starts with the company,
-- the fiscal year, the account and the day), so the only verifikat looked up
-- are that company's own of those days. What a statement costs follows the
-- number of companies in it, which the caller decides, not the size of
-- everyone's books. A company whose locator is not built yet
-- (ledger_account_days_ready) is read from its own verifikat of the days.
--
-- The answer is the one companies_with_equity_payouts gives, for the companies
-- asked about: the conditions on the verifikat and its lines are restated word
-- for word. All of the company's fiscal years are looked in, not only the ones
-- that overlap the days: a verifikat from before 20261024140200 can be dated
-- outside its year.
--
-- companies_with_equity_payouts stays: the code in production calls it until
-- the deploy that follows. Nothing calls it after that, and a later migration
-- can drop it.
--
-- pg-test: tests/pg/companies-with-equity-payouts-among.pg.test.ts

CREATE FUNCTION public.companies_with_equity_payouts_among(
  p_company_ids uuid[],
  p_from date,
  p_to date,
  p_paid_from text[],
  p_decided_from text[],
  p_not_events text[]
)
RETURNS TABLE (company_id uuid)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT DISTINCT asked.id
  FROM (
    SELECT u.id, public.ledger_account_days_ready(u.id) AS located
    FROM unnest(p_company_ids) AS u(id)
  ) asked
  CROSS JOIN LATERAL (
    -- The verifikat that can have a line on the accounts. Only one of the two
    -- halves runs for a company.
    SELECT x.journal_entry_id
    FROM public.fiscal_periods fp
    JOIN public.ledger_account_entries x ON x.company_id = fp.company_id AND x.fiscal_period_id = fp.id
    WHERE asked.located
      AND fp.company_id = asked.id
      AND x.account_number = ANY (p_paid_from)
      AND x.entry_date BETWEEN p_from AND p_to
    UNION ALL
    SELECT own.id
    FROM public.journal_entries own
    WHERE NOT asked.located
      AND own.company_id = asked.id
      AND own.entry_date BETWEEN p_from AND p_to
  ) candidate
  JOIN public.journal_entries e ON e.id = candidate.journal_entry_id
  WHERE e.status = 'posted'
    AND e.source_type <> ALL (p_not_events)
    AND EXISTS (
      SELECT 1
      FROM public.journal_entry_lines l
      WHERE l.journal_entry_id = e.id
        AND l.account_number = ANY (p_paid_from)
        AND l.debit_amount > 0
    )
    AND EXISTS (
      SELECT 1
      FROM public.journal_entry_lines c
      WHERE c.journal_entry_id = e.id
        AND c.credit_amount > 0
        AND c.account_number <> '2898'
        AND c.account_number <> ALL (p_decided_from)
    )
$$;

COMMENT ON FUNCTION public.companies_with_equity_payouts_among(uuid[], date, date, text[], text[], text[]) IS
  'Of p_company_ids, the companies with a posted verifikat of an event (source_type not in p_not_events) dated between p_from and p_to that debits one of p_paid_from (2098, 2091) and credits an account that is neither 2898 nor one of p_decided_from: what companies_with_equity_payouts answers, read per company so the cost follows the companies asked about. The daily deadline run asks for a slice of companies at a time.';

REVOKE ALL ON FUNCTION public.companies_with_equity_payouts_among(uuid[], date, date, text[], text[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.companies_with_equity_payouts_among(uuid[], date, date, text[], text[], text[]) TO service_role;

NOTIFY pgrst, 'reload schema';
