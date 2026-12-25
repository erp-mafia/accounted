-- Validates the constraints 20261223194307 added NOT VALID, in a transaction
-- of its own: the scan holds no lock that stops reads or writes. Another long
-- transaction on the tables makes it give up after three seconds.
-- pg-test: covered-by tests/pg/invoices-vat-registration.pg.test.ts
SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.invoices VALIDATE CONSTRAINT invoices_vat_registration_fkey;
ALTER TABLE public.invoices VALIDATE CONSTRAINT invoices_vat_registration_check;
ALTER TABLE public.invoice_items VALIDATE CONSTRAINT invoice_items_vat_account_check;
