-- document_attachments: a document by its company and its id, which the keys
-- of 20261211063040 point at. Built as the customers' index is
-- (20261211062110).
-- pg-test: covered-by tests/pg/own-company-references.pg.test.ts
--
-- idx_document_attachments_company_id_id holds the same columns in the same
-- order for the reads in id order, but it is not unique, so no key can use
-- it. This one takes its place: 20261211063040 drops the old one.

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.document_attachments_company_id_id_key;

RESET lock_timeout;

CREATE UNIQUE INDEX CONCURRENTLY document_attachments_company_id_id_key
  ON public.document_attachments (company_id, id);

RESET statement_timeout;
