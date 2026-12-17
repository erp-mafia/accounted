-- invoice_inbox_items: the index on the inflow sorter's link to the supplier
-- invoice an item concerns (concerns_supplier_invoice_id, 20261217160100). The
-- foreign key's probe when a supplier invoice is deleted (ON DELETE SET NULL)
-- and a read of the items linked to one look rows up by it. Partial: only a
-- linked item has a value.
--
-- Built CONCURRENTLY so the Inkorg keeps reading and the doors keep filing
-- during the build; the CLI that applies migrations runs it outside the
-- migration's transaction, and a half-built index left by a cancelled run is
-- dropped first (on a normal run the drop finds nothing), so a second run, or
-- a second applier, ends with the same one index. As in
-- 20261216164510_document_attachments_search_text_index, the timeout is lifted
-- for the build and restored after, and the drop gives up within seconds
-- instead of holding the table behind a long transaction.
--
-- pg-test: covered-by tests/pg/inbox-items-sorted-place.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_invoice_inbox_items_concerns_supplier_invoice;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_invoice_inbox_items_concerns_supplier_invoice
  ON public.invoice_inbox_items (concerns_supplier_invoice_id)
  WHERE concerns_supplier_invoice_id IS NOT NULL;

RESET statement_timeout;
