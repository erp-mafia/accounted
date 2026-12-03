-- Run the read-only preflight in docs/self-billed-invoice-index.md before
-- applying. A collision (including one committed during the build) must
-- fail the migration. Never skip an existing name or drop a valid index.
-- pg-test: covered-by tests/pg/self-billing-invoice.pg.test.ts
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.invoices
    WHERE is_self_billed AND company_id IS NOT NULL AND customer_id IS NOT NULL
      AND external_invoice_number IS NOT NULL
    GROUP BY company_id, customer_id, btrim(external_invoice_number)
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Received self-billing invoice numbers need maintainer review'
      USING ERRCODE = '23505', HINT = 'Run the read-only report in docs/self-billed-invoice-index.md before retrying.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX CONCURRENTLY idx_invoices_self_billed_number
  ON public.invoices (company_id, customer_id, (btrim(external_invoice_number)))
  WHERE is_self_billed;
