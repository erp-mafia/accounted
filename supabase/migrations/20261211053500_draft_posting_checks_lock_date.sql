-- Posting a draft checks the company's lock date
-- (company_settings.bookkeeping_locked_through), as saving a new verifikat
-- and moving one to another date do.
--
-- enforce_company_lock_date (20260401200000) runs on INSERT and on UPDATE OF
-- entry_date. The step that makes a saved draft a verifikat, draft -> posted,
-- changes neither, so it gets a trigger of its own on the same function: one
-- rule and one refusal ("Bokföringen är låst t.o.m. ..."), which the app
-- answers as PERIOD_LOCKED (src/lib/errors/database-refusal.ts). The
-- posting rolls back whole: the draft stays a draft, the number
-- commit_journal_entry reserved goes back, and the draft can be posted on a
-- date after the lock date.
--
-- A locked or closed fiscal year needs nothing here: enforce_period_lock
-- (migration 017) runs on every UPDATE.
--
-- Only draft -> posted. The rest of what happens to a verifikat behind the
-- lock date keeps its own rules: its storno, dated after the lock date, marks
-- it reversed; deleting that storno puts it back (reversed -> posted); a
-- rättelse RPC reads the lock date itself; a draft is cancelled.
--
-- Why a trigger and not a check in commit_journal_entry: a draft is also
-- posted by write_sie_job_entries, undo_sie_import_chunk,
-- undo_sie_duplicate_repair_chunk and an update of the row itself. One
-- trigger covers them all and any later path, and no function is restated
-- (precedents: check_balance_on_post, 20261016110000).
--
-- Named to fire after the other BEFORE triggers but the fiscal year check
-- (zz_enforce_entry_date_in_fiscal_period), as trg_enforce_company_lock_date
-- does, so their refusals keep their own words.
--
-- lock_timeout: CREATE TRIGGER takes a short table lock on journal_entries.
-- If a long transaction holds it, the migration fails after 5 s and is
-- re-run, instead of queueing every commit behind it (precedent
-- 20261016110000). One statement, so the limit holds whether the runner
-- sends the file in a transaction or not.
--
-- pg-test: covered-by tests/pg/draft-posting-lock-date.pg.test.ts

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE OR REPLACE TRIGGER trg_enforce_company_lock_date_on_post
    BEFORE UPDATE ON public.journal_entries
    FOR EACH ROW
    WHEN (OLD.status = 'draft' AND NEW.status = 'posted')
    EXECUTE FUNCTION public.enforce_company_lock_date();
END;
$$;
