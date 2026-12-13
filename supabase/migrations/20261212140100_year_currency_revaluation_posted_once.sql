-- The year's own currency revaluation is posted once per fiscal year.
--
-- executeCurrencyRevaluation (src/lib/bookkeeping/currency-revaluation.ts)
-- posts a fiscal year's own currency revaluation: the year-end close's step
-- 2 on the balansdag, and the v1 and MCP doors on a day the caller names. It
-- reads whether the year has one (postedBalansdagRevaluationIn) and posts it
-- after, in a request of its own, so two requests that both read before
-- either posted (a double click on Verkställ, two tabs, the close beside the
-- v1 door) each posted one, and the year's foreign-currency items were
-- valued twice. They are valued once, at the balansdag rate (ÅRL 4 kap.
-- 13 §; BFNAR 2012:1 punkt 30.3; BFNAR 2016:10 punkterna 13.5 and 17.8).
--
-- refuse_second_year_currency_revaluation: the step that posts a
-- currency_revaluation without source_id (draft to posted, inside
-- commit_journal_entry) is refused while the fiscal year has its own posted
-- already: PT409 CURRENCY_REVALUATION_ALREADY_EXISTS, the id of the one
-- posted in DETAIL. The trigger takes the company row lock
-- commit_journal_entry takes first (lock_cash_account_company), so two
-- postings for one company read one after the other, and the second reads
-- the first once it has committed. A refused posting draws no voucher
-- number; the engine cancels its draft.
--
-- What is the year's own is what the application's read counts
-- (postedBalansdagRevaluationIn and revaluationsTurnedBackInYear in
-- currency-revaluation.ts): a posted currency_revaluation of the company and
-- fiscal year with no source_id that no currency_revaluation of the same
-- year names, posted or stornoed. The återföring of the previous year's
-- revaluation names it in source_id and is not one; neither is a month end's
-- revaluation (currency-revaluation-monthly.ts), whose återföring of the next
-- day names it. commit_monthly_currency_revaluation posts the month end's
-- revaluation while that återföring is still a draft, so for the verifikat
-- being posted a draft that names it counts as well. A stornoed revaluation
-- (status reversed), as a reopened year leaves it, is not counted: the year
-- is valued again.
--
-- pg-test: tests/pg/year-currency-revaluation-posted-once.pg.test.ts

CREATE FUNCTION public.refuse_second_year_currency_revaluation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_posted uuid;
BEGIN
  -- The company lock every commit takes first; a no-op for
  -- commit_journal_entry, which holds it already.
  PERFORM 1 FROM public.companies WHERE id = NEW.company_id FOR NO KEY UPDATE;

  -- A month end's revaluation, named by its återföring of the same year.
  IF EXISTS (
    SELECT 1
      FROM public.journal_entries named
     WHERE named.company_id = NEW.company_id
       AND named.fiscal_period_id = NEW.fiscal_period_id
       AND named.source_type = 'currency_revaluation'
       AND named.source_id = NEW.id
       AND named.status IN ('draft', 'posted', 'reversed')
  ) THEN
    RETURN NEW;
  END IF;

  SELECT je.id INTO v_posted
    FROM public.journal_entries je
   WHERE je.company_id = NEW.company_id
     AND je.fiscal_period_id = NEW.fiscal_period_id
     AND je.source_type = 'currency_revaluation'
     AND je.source_id IS NULL
     AND je.status = 'posted'
     AND je.id <> NEW.id
     AND NOT EXISTS (
       SELECT 1
         FROM public.journal_entries named
        WHERE named.company_id = je.company_id
          AND named.fiscal_period_id = je.fiscal_period_id
          AND named.source_type = 'currency_revaluation'
          AND named.source_id = je.id
          AND named.status IN ('posted', 'reversed')
     )
   ORDER BY je.entry_date, je.id
   LIMIT 1;

  IF v_posted IS NOT NULL THEN
    RAISE EXCEPTION 'CURRENCY_REVALUATION_ALREADY_EXISTS'
      USING ERRCODE = 'PT409', DETAIL = v_posted::text;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.refuse_second_year_currency_revaluation() IS
  'BEFORE UPDATE trigger on journal_entries: a currency_revaluation without source_id is not posted while its fiscal year has its own posted already (PT409 CURRENCY_REVALUATION_ALREADY_EXISTS, the posted one in DETAIL). Read under the company row lock, so two requests post one. A month end''s revaluation, which its återföring of the same year names, is not the year''s own.';

REVOKE ALL ON FUNCTION public.refuse_second_year_currency_revaluation() FROM PUBLIC, anon, authenticated;

-- lock_timeout: CREATE TRIGGER takes a short table lock on journal_entries.
-- If a long transaction holds it, the migration fails after 5 s and is
-- re-run, instead of queueing every commit behind it (precedent
-- 20261016110000). One statement, so the limit holds whether the runner
-- sends the file in a transaction or not.

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE TRIGGER refuse_second_year_currency_revaluation
    BEFORE UPDATE OF status ON public.journal_entries
    FOR EACH ROW
    WHEN (OLD.status = 'draft' AND NEW.status = 'posted'
          AND NEW.source_type = 'currency_revaluation' AND NEW.source_id IS NULL)
    EXECUTE FUNCTION public.refuse_second_year_currency_revaluation();

  COMMENT ON TRIGGER refuse_second_year_currency_revaluation ON public.journal_entries IS
    'The fiscal year''s own currency revaluation is posted once: see refuse_second_year_currency_revaluation().';
END;
$$;
