-- One live verifikat per spend expense. Same race guard as
-- journal_entries_pos_daily_sales_live_unique: two concurrent bookings of
-- the same expense must not both post; draft included so the loser fails at
-- the draft insert, before it can spend a voucher number.
--
-- Built CONCURRENTLY so bookkeeping keeps reading and writing journal_entries
-- during the build (a plain CREATE INDEX holds writes for the whole scan of
-- the table); the CLI that applies migrations runs it outside the migration's
-- transaction. A half-built index left by a cancelled run is dropped first
-- (on a normal run the drop finds nothing). As in
-- 20261126000200_journal_entries_company_id_id_period_index, the statement
-- timeout is lifted for the build and restored after, and the drop gives up
-- within seconds instead of holding the table behind a long transaction.
--
-- pg-test: covered-by tests/pg/spend-expenses.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.journal_entries_spend_item_live_unique;

RESET lock_timeout;

CREATE UNIQUE INDEX CONCURRENTLY journal_entries_spend_item_live_unique
  ON public.journal_entries (company_id, source_id)
  WHERE source_type = 'spend_item'
    AND source_id IS NOT NULL
    AND status IN ('draft', 'posted');

RESET statement_timeout;
