-- Validates the constraints 20261224014507 added NOT VALID, in a transaction
-- of its own: the scans hold no lock that stops reads or writes. Another long
-- transaction on the tables makes it give up after three seconds. No row can
-- fail them: the columns are new, and the reverse charge rates only got more
-- values.
--
-- pg-test: covered-by tests/pg/supplier-invoices-vat-registration.pg.test.ts
SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.supplier_invoices
  VALIDATE CONSTRAINT supplier_invoices_vat_registration_fkey;
ALTER TABLE public.supplier_invoices
  VALIDATE CONSTRAINT supplier_invoices_registration_purchase_check;
ALTER TABLE public.supplier_invoices
  VALIDATE CONSTRAINT supplier_invoices_vat_registration_check;
ALTER TABLE public.supplier_invoice_items
  VALIDATE CONSTRAINT supplier_invoice_items_vat_accounts_check;
ALTER TABLE public.supplier_invoice_items
  VALIDATE CONSTRAINT supplier_invoice_items_reverse_charge_rate_check;
