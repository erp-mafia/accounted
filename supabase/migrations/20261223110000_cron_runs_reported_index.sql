-- cron_runs: the index behind "when was this job last reported".
-- pg-test: tests/pg/scale-indexes.pg.test.ts
--
-- The watch over the scheduled jobs (lib/cron/watch.ts) asks, for each job
-- with a new problem, for the newest alerted_at of that job and that kind of
-- problem: a job reported within the last hours is not reported again. No
-- index held alerted_at, so the answer came from idx_cron_runs_path_started
-- (path, started_at): every run of the job, one row at a time, to find the few
-- that were ever reported. The ledger keeps 45 days, so a job that runs every
-- minute has tens of thousands of rows, and once such a job failed, the read
-- ran past the statement timeout on every pass of the watch.
--
-- With this index the read is one entry, however many runs the job has.
-- Partial: only reported rows are in it, and nearly every run is a success
-- that is never reported, so opening and closing a run writes nothing here.
--
-- Built CONCURRENTLY so the jobs keep opening and closing their rows during
-- the build; the CLI that applies migrations runs it outside the migration's
-- transaction, and a half-built index left by a cancelled run is dropped first
-- (on a normal run the drop finds nothing). As in
-- 20261219093000_journal_entries_posted_source_number_index, the timeout is
-- lifted for the build and restored after, and the drop gives up within
-- seconds instead of holding the table behind a long transaction.

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_cron_runs_reported;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_cron_runs_reported
  ON public.cron_runs (path, status, alerted_at DESC)
  WHERE alerted_at IS NOT NULL;

RESET statement_timeout;
