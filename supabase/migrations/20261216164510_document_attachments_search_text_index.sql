-- document_attachments: the command palette's document search by a typed
-- word (search_documents_by_reading, 20261216164500), from a trigram index on
-- document_search_text: the file name, the seller and the invoice number read
-- off the document. Without it every document of the company is read and its
-- reading unpacked for each word typed.
--
-- Built CONCURRENTLY so uploads and readings keep writing during the build;
-- the CLI that applies migrations runs it outside the migration's
-- transaction, and a half-built index left by a cancelled run is dropped
-- first (on a normal run the drop finds nothing). As in
-- 20261126000100_document_attachments_backfill_walk_index, the timeout is
-- lifted for the build and restored after, and the drop gives up within
-- seconds instead of holding the table behind a long transaction.
--
-- pg-test: covered-by tests/pg/document-search-by-reading.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_document_attachments_search_text;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_document_attachments_search_text
  ON public.document_attachments
  USING gin (public.document_search_text(file_name, extracted_data) extensions.gin_trgm_ops);

RESET statement_timeout;
