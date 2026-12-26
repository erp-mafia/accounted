-- The invoices of one VAT registration (invoices.vat_registration_id,
-- 20261223194307): read when its number changes, and by the check that a
-- registration in use is not deleted.
--
-- Built CONCURRENTLY so invoices keep being written during the build; the CLI
-- that applies migrations runs it outside the migration's transaction, and a
-- half-built index left by a cancelled run is dropped first (on a normal run
-- the drop finds nothing). As in 20261204070000, the timeout is lifted for
-- the build and restored after, and the drop gives up within seconds instead
-- of holding the table behind a long transaction.
--
-- pg-test: covered-by tests/pg/invoices-vat-registration.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_invoices_vat_registration;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_invoices_vat_registration
  ON public.invoices (vat_registration_id, company_id)
  WHERE vat_registration_id IS NOT NULL;

RESET statement_timeout;
