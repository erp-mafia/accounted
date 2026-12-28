-- document_attachments: the documents waiting to be read again after the AI
-- provider could not take the call, from an index.
--
-- The inbox sweep (selectCandidates, src/extensions/general/invoice-inbox/
-- lib/provider-retry.ts) asks for them once per attempt number, several times
-- an hour. With nothing to find them by, the statement took every inbox item
-- of the last 14 days and looked up each one's document. In October that was
-- 65 ms and 20,000 buffers, and no index was added; by 2026-12-28 it was
-- 78,000 buffers a call, and it passed the 8 s statement timeout when the
-- database was busy, so nothing was read again on those passes. Almost always
-- there is nothing to find.
--
-- Only the stamps a retry starts from are in the index: the upload's failed
-- reading and the first retry's (PROVIDER_RETRY_MAX_ATTEMPTS is three
-- readings). A document at the cap, and one that has a reading, leave it. The
-- stamps are listed one by one because the planner proves "= a stamp" from a
-- list, not from a LIKE.
--
-- Built CONCURRENTLY, as 20261204070000 and for the same reasons: uploads
-- keep writing during the build, a half-built index left by a cancelled run
-- is dropped first, and the drop gives up within seconds instead of holding
-- the table behind a long transaction.
--
-- pg-test: covered-by tests/pg/inbox-provider-retry-index.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_document_attachments_provider_retry;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_document_attachments_provider_retry
  ON public.document_attachments (extraction_model, extracted_at)
  WHERE extraction_model IN ('failed:provider_unavailable', 'failed:provider_unavailable:2')
    AND extracted_data IS NULL;

RESET statement_timeout;
