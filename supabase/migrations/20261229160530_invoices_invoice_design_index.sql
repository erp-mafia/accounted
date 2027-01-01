-- The invoices of one design (invoices.invoice_design_id, 20261229160510):
-- read by the check that a design in use is not deleted.
--
-- Built CONCURRENTLY so invoices keep being written during the build; the CLI
-- that applies migrations runs it outside the migration's transaction, and a
-- half-built index left by a cancelled run is dropped first (on a normal run
-- the drop finds nothing). As in 20261223194333, the timeout is lifted for
-- the build and restored after, and the drop gives up within seconds instead
-- of holding the table behind a long transaction.
--
-- pg-test: covered-by tests/pg/invoice-designs.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_invoices_invoice_design;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_invoices_invoice_design
  ON public.invoices (invoice_design_id, company_id)
  WHERE invoice_design_id IS NOT NULL;

RESET statement_timeout;
