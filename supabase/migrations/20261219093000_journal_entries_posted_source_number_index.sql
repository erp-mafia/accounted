-- journal_entries: the index sie_append_plan needs to look up the year's
-- posted copy of a source voucher by its number.
--
-- The plan's company_reversed step asks, for each of the year's reversed
-- imported copies, whether the year holds a posted copy of the same source
-- voucher (20261215043100). No index answered that by number: the partial
-- indexes on the source voucher require source_type = 'import' or a series,
-- and the check names neither. The posted copy was found by reading the
-- company's whole year again for every reversed copy, so a year whose first
-- import was replaced (every copy reversed by the undo, then booked again)
-- read the year once per voucher. A pooled connection runs the function's
-- generic plan, which expects a handful of rows for one company's year and
-- keeps that loop, and the plan ran past the statement timeout on every
-- request for such a year: the nightly Fortnox top-up of that company
-- stopped adding vouchers.
--
-- With this index the check is one lookup per reversed copy. Partial: only
-- posted entries with a source number are in it, and the check's equality on
-- the number implies one, so the plan can use it. No function changes.
--
-- Built CONCURRENTLY so bookkeeping keeps writing during the build; the CLI
-- that applies migrations runs it outside the migration's transaction, and a
-- half-built index left by a cancelled run is dropped first (on a normal run
-- the drop finds nothing). As in
-- 20261216164510_document_attachments_search_text_index, the timeout is
-- lifted for the build and restored after, and the drop gives up within
-- seconds instead of holding the table behind a long transaction.
--
-- pg-test: tests/pg/sie-append-plan-posted-copy-lookup.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_journal_entries_posted_source_number;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_journal_entries_posted_source_number
  ON public.journal_entries (company_id, fiscal_period_id, source_voucher_number)
  WHERE status = 'posted' AND source_voucher_number IS NOT NULL;

RESET statement_timeout;
