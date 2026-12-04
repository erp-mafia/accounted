-- document_attachments: the integrity queue's walk over the documents that
-- were never checked, oldest first, read from an index.
--
-- next_documents_for_integrity_check() (the nightly document verify cron,
-- app/api/documents/verify/cron) read every current document to pick its
-- batch: a sequential scan of the whole table, one probe per document into
-- document_integrity_checks, then a sort of all of them. The function's own
-- migration measured that on a table a fraction of today's size
-- (20260901130000); its cost grew with every document stored until the call
-- passed the 8 s statement timeout, and the cron answered 503 without
-- checking a single document that night.
--
-- The queue takes the never-checked documents first, oldest created first,
-- and almost every document is in that group. With this index the function
-- walks them in that order and stops at its batch
-- (20261204070100_next_documents_for_integrity_check_from_index): it passes
-- the documents already checked at the head of the order and then reads one
-- batch. id and created_at are included so that walk, and its probe for a
-- check row, read the index alone: only the batch is read from the table.
--
-- Keyed on created_at AT TIME ZONE 'UTC', not on created_at: the UTC time
-- orders exactly as created_at does, but only the queue orders by it, so the
-- index serves the queue and nothing else. Keyed on created_at, the planner
-- takes it for a company's newest current documents (ORDER BY created_at
-- DESC LIMIT n, as GET /api/documents reads them) and, for a company whose
-- documents are all old, walks back through every other company's newer
-- rows before it finds one (in a local test, 600,000 rows filtered out to
-- return 50, four times slower than the company index it replaced).
--
-- Built CONCURRENTLY so uploads keep writing during the build; the CLI that
-- applies migrations runs it outside the migration's transaction, and a
-- half-built index left by a cancelled run is dropped first (on a normal run
-- the drop finds nothing). As in 20261126000100, the timeout is lifted for
-- the build and restored after, and the drop gives up within seconds instead
-- of holding the table behind a long transaction.
--
-- pg-test: covered-by tests/pg/document-integrity-checks.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_document_attachments_integrity_queue;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_document_attachments_integrity_queue
  ON public.document_attachments ((created_at AT TIME ZONE 'UTC'))
  INCLUDE (id, created_at)
  WHERE is_current_version = true;

RESET statement_timeout;
