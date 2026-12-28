-- The purchases of one VAT registration (supplier_invoices.vat_registration_id,
-- 20261224014507): read by its report, and by the check that a registration in
-- use is not deleted.
--
-- Built CONCURRENTLY, outside the migration's transaction, as in
-- 20261223194333: supplier invoices keep being written during the build, and a
-- half-built index left by a cancelled run is dropped first.
--
-- pg-test: covered-by tests/pg/supplier-invoices-vat-registration.pg.test.ts

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_supplier_invoices_vat_registration;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY idx_supplier_invoices_vat_registration
  ON public.supplier_invoices (vat_registration_id, company_id)
  WHERE vat_registration_id IS NOT NULL;

RESET statement_timeout;
