-- document_attachments: the command palette's document search by a typed
-- amount (search_documents_by_reading, 20261216164500), from the company and
-- the total read off the document. Only documents with a read total are in
-- it; an equality on the total implies one, so the search can use it.
--
-- Built CONCURRENTLY, as 20261216164510 and for the same reasons.
--
-- pg-test: covered-by tests/pg/document-search-by-reading.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_document_attachments_read_total;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_document_attachments_read_total
  ON public.document_attachments (company_id, (extracted_data #> '{totals,total}'))
  WHERE extracted_data #> '{totals,total}' IS NOT NULL;

RESET statement_timeout;
