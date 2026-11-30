-- transactions: a company's bank rows by date, newest first, then by id.
--
-- The bank transactions page (app/(dashboard)/transactions/page.tsx) lists a
-- company's rows 200 at a time ordered by date descending and id ascending,
-- with or without a date range, and each row brings its verifikat links and
-- its parts with it.
--
-- No index holds a company's rows in date order: (company_id) has no date,
-- (company_id, date) covers only rows with no journal_entry_id, and (date)
-- covers every company. To return a page without sorting the whole company
-- first the planner walks (date) backwards across all companies and throws
-- away every row that is not this company's, joining the links and parts for
-- each row it keeps. For a company whose rows are a small share of a busy
-- period that is tens of thousands of other companies' rows read to find
-- 200, on every page and every refetch.
--
-- This index holds one company's rows in exactly the order the page asks for,
-- so a page is its first 200 entries and a date range is a slice of it. The
-- ascending order by date is the same index read backwards, with a sort
-- inside each day only.
--
-- It also serves the reads that take a company's rows in a date range and
-- order them some other way, such as the booking duplicate check
-- (lib/transactions/booking-duplicate-detection.ts, by id): the range is one
-- slice of this index, where it was the intersection of (company_id) and
-- (date).
--
-- Its leading column makes idx_transactions_company_id redundant for
-- lookups; dropping that one is left to a later change.
--
-- The code needs no change: before the index exists the same reads run as
-- they do today.
--
-- Built CONCURRENTLY so bank sync and bookings keep writing during the build;
-- the CLI that applies migrations runs it outside the migration's
-- transaction, and a half-built index left by a cancelled run is dropped
-- first (on a normal run the drop finds nothing). As in
-- 20261126000200_journal_entries_company_id_id_period_index, the timeout is
-- lifted for the build and restored after, and the drop gives up within
-- seconds instead of holding the table behind a long transaction.
--
-- pg-test: skip an index only; no trigger, RPC, policy or constraint changes.

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_transactions_company_date_id;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_transactions_company_date_id
  ON public.transactions (company_id, date DESC, id);

RESET statement_timeout;
