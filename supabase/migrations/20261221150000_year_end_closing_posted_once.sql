-- A fiscal year's årsbokslut (resultatavslut) is posted once.
--
-- executeYearEndClosing (src/lib/core/bookkeeping/year-end-service.ts) checks
-- that the year is ready, posts the closing verifikat, checks that the result
-- accounts net to zero, and only then locks and closes the year, each step a
-- request of its own. Two closes at once (a double click on Verkställ, two
-- tabs, the app beside an API or MCP door) both passed the readiness check
-- and each posted a closing verifikat. Which one noticed depended on timing:
-- when the second one posted after the first had checked the result accounts
-- and before it locked the year, the first went on to lock and close the
-- year, the second's storno of its own verifikat was refused by that lock,
-- and the year was closed with its result carried to equity twice and no
-- opening balance in the next year. A closed year can no longer be corrected
-- (BFL 5 kap. 5 §, the period lock).
--
-- refuse_second_year_closing: the step that posts a year_end verifikat named
-- "Årsbokslut ..." (draft to posted, inside commit_journal_entry) is refused
-- while the fiscal year has another one posted: PT409
-- YEAR_END_CLOSING_ALREADY_POSTED, the id of the one posted in DETAIL. The
-- trigger takes the company row lock commit_journal_entry takes first
-- (lock_cash_account_company), so two postings for one company read one after
-- the other, and the second reads the first once it has committed. A refused
-- posting draws no voucher number; the engine cancels its draft.
--
-- The same refusal answers the insert of a closing draft for a year that
-- has one posted already, so the close that comes second leaves no draft
-- behind: a draft refused at its posting is cancelled by the engine, and when
-- the first close has locked the year by then, the cancellation is refused
-- and the draft stays in the closed year. The insert check takes no lock; the
-- check at posting is the one that holds.
--
-- What counts is what the close writes: source_type 'year_end' and the
-- description "Årsbokslut <year name>" (the same kind of description match
-- uq_year_end_corporate_tax_per_period makes for bolagsskatt). A closing
-- verifikat that was stornoed (status reversed), as a reopened year leaves
-- it, is not counted: the year is closed again. Its storno has source_type
-- 'storno' and is not one either. No existing verifikat is read or changed by
-- this migration; only postings from now on are checked.
--
-- pg-test: tests/pg/year-end-closing-posted-once.pg.test.ts

CREATE FUNCTION public.refuse_second_year_closing()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_posted uuid;
BEGIN
  -- The company lock every commit takes first; a no-op for
  -- commit_journal_entry, which holds it already. Not for the insert of a
  -- draft, which posts nothing.
  IF TG_OP = 'UPDATE' THEN
    PERFORM 1 FROM public.companies WHERE id = NEW.company_id FOR NO KEY UPDATE;
  END IF;

  SELECT je.id INTO v_posted
    FROM public.journal_entries je
   WHERE je.company_id = NEW.company_id
     AND je.fiscal_period_id = NEW.fiscal_period_id
     AND je.source_type = 'year_end'
     AND je.description LIKE 'Årsbokslut %'
     AND je.status = 'posted'
     AND je.id <> NEW.id
   ORDER BY je.voucher_number, je.id
   LIMIT 1;

  IF v_posted IS NOT NULL THEN
    RAISE EXCEPTION 'YEAR_END_CLOSING_ALREADY_POSTED'
      USING ERRCODE = 'PT409', DETAIL = v_posted::text;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.refuse_second_year_closing() IS
  'BEFORE INSERT and BEFORE UPDATE trigger on journal_entries: a year_end verifikat named "Årsbokslut ..." is not drafted or posted while its fiscal year has another one posted (PT409 YEAR_END_CLOSING_ALREADY_POSTED, the posted one in DETAIL). Read under the company row lock, so two closes at once post one closing verifikat.';

REVOKE ALL ON FUNCTION public.refuse_second_year_closing() FROM PUBLIC, anon, authenticated;

-- lock_timeout: CREATE TRIGGER takes a short table lock on journal_entries.
-- If a long transaction holds it, the migration fails after 5 s and is
-- re-run, instead of queueing every commit behind it (precedent
-- 20261212140100). One statement, so the limit holds whether the runner
-- sends the file in a transaction or not.

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE TRIGGER refuse_second_year_closing
    BEFORE UPDATE OF status ON public.journal_entries
    FOR EACH ROW
    WHEN (OLD.status = 'draft' AND NEW.status = 'posted'
          AND NEW.source_type = 'year_end' AND NEW.description LIKE 'Årsbokslut %')
    EXECUTE FUNCTION public.refuse_second_year_closing();

  CREATE TRIGGER refuse_second_year_closing_draft
    BEFORE INSERT ON public.journal_entries
    FOR EACH ROW
    WHEN (NEW.status = 'draft' AND NEW.source_type = 'year_end' AND NEW.description LIKE 'Årsbokslut %')
    EXECUTE FUNCTION public.refuse_second_year_closing();

  COMMENT ON TRIGGER refuse_second_year_closing ON public.journal_entries IS
    'A fiscal year''s årsbokslut is posted once: see refuse_second_year_closing().';
  COMMENT ON TRIGGER refuse_second_year_closing_draft ON public.journal_entries IS
    'No closing draft for a year whose årsbokslut is posted: see refuse_second_year_closing().';
END;
$$;
