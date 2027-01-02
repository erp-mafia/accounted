-- document_attachments: what says whether a verifikat has an underlag, from
-- an index alone.
--
-- verifikat_ids_with_underlag (20270102113611) reads, for all of a company's
-- documents on verifikat, which verifikat it is, whether the version is
-- current, whether the link is struck and whether the file is empty. From the
-- table that is a page for nearly every document, and pages nobody has read
-- for a while come from disk: most of the time the count of missing underlag
-- took. The index holds every column the question needs.
--
-- Built CONCURRENTLY, as 20270102113517 and for the same reasons.
--
-- pg-test: covered-by tests/pg/verifikat-underlag-one-rule.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_document_attachments_company_entry;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_document_attachments_company_entry
  ON public.document_attachments (company_id, journal_entry_id)
  INCLUDE (id, is_current_version, link_struck_at, file_size_bytes)
  WHERE journal_entry_id IS NOT NULL;

RESET statement_timeout;
