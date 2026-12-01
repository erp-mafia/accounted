-- Run the read-only preflight in docs/self-billed-invoice-index.md before
-- applying. A collision (including one committed during the build) must
-- fail the migration. Never skip an existing name or drop a valid index.
-- pg-test: covered-by tests/pg/self-billing-invoice.pg.test.ts
CREATE UNIQUE INDEX CONCURRENTLY idx_invoices_self_billed_number
  ON public.invoices (company_id, customer_id, (btrim(external_invoice_number)))
  WHERE is_self_billed;
