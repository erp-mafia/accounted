-- Validates the keys 20261229160510 added NOT VALID, in a transaction of its
-- own: the scan holds no lock that stops reads or writes. Another long
-- transaction on the tables makes it give up after three seconds.
-- pg-test: covered-by tests/pg/invoice-designs.pg.test.ts
SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.invoices VALIDATE CONSTRAINT invoices_invoice_design_fkey;
ALTER TABLE public.sales_orders VALIDATE CONSTRAINT sales_orders_invoice_design_fkey;
ALTER TABLE public.recurring_invoice_schedules VALIDATE CONSTRAINT recurring_invoice_schedules_invoice_design_fkey;
