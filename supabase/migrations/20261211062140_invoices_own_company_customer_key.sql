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
-- transaction.
--
-- Replacing a key locks both its tables for a moment, and nearly every page
-- reads these two: they have a migration of their own, and both locks are
-- taken before the first change. Each is waited for half a second at most,
-- which is shorter than the wait after which Postgres looks for a deadlock:
-- when one of the tables is taken, the migration lets go of both and tries
-- again a second later, so that no request waits long behind it.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.invoices, public.customers IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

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
