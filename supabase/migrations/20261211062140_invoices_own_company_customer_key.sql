-- An invoice names a customer of its own company.
-- pg-test: tests/pg/own-company-references.pg.test.ts
--
-- Same-company integrity by construction (the dimensions pattern), as the
-- salary rows have it (20261211030500): the key holds the invoice's company_id
-- beside its customer.
--
-- It replaces the key on the id alone, with the same name and the same ON
-- DELETE action: a customer that is removed leaves the invoice, without a
-- customer, as before. Replaced, not added beside it: with two keys between
-- two tables PostgREST refuses the embed the app reads them with,
-- customer:customers(...) (PGRST201).
--
-- The key is added NOT VALID, so this migration scans nothing: new rows are
-- checked at once, and 20261211062200 validates the existing ones in its own
-- transaction. Dropping a key locks both its tables for a moment, and these
-- two are read by every page: a migration of their own, so that they wait for
-- no other table's lock, and lock_timeout fails the migration job instead of
-- queueing reads and writes behind a long transaction. The drop comes first:
-- it takes invoices, then customers, the order in which an invoice is read
-- and saved.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER TABLE public.invoices
    DROP CONSTRAINT invoices_customer_id_fkey;

  -- What the key points at: the index is built (20261211062110), so attaching
  -- it reads no rows.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'customers_id_company_id_key'
      AND conrelid = 'public.customers'::regclass
  ) THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_id_company_id_key
      UNIQUE USING INDEX customers_id_company_id_key;
  END IF;

  -- Only the customer is cleared: the invoice stays its company's.
  ALTER TABLE public.invoices
    ADD CONSTRAINT invoices_customer_id_fkey
    FOREIGN KEY (customer_id, company_id)
    REFERENCES public.customers (id, company_id) ON DELETE SET NULL (customer_id) NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
