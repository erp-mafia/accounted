-- Change feed indexes: ?updated_since on the v1 list endpoints (#3651).
--
-- GET /api/v1/companies/{id}/{invoices,supplier-invoices,customers,suppliers,
-- employees}?updated_since=... reads
--   WHERE company_id = $1 AND updated_at >= $2
--     [AND updated_at >= $3
--      AND (updated_at > $3 OR (updated_at = $3 AND id > $4))]
--   ORDER BY updated_at, id LIMIT n
-- None of the five tables has an index that starts with (company_id,
-- updated_at), so each page would read every row the company has and sort
-- it. (company_id, updated_at, id) serves the order, and the plain
-- updated_at >= bounds (the watermark, then the cursor's updated_at) start
-- the range scan at the page's first possible row. The OR keyset is applied
-- as a filter inside that range: on its own it cannot bound the scan, which
-- is why the cursor's plain bound is there, so page N does not re-read every
-- earlier row. A sync that polls every few minutes touches only the rows
-- changed since its last call.
--
-- updated_at on all five is kept by the update_updated_at_column() BEFORE
-- UPDATE trigger (customers_updated_at, invoices_updated_at,
-- set_updated_at_supplier_invoices, set_updated_at_suppliers,
-- employees_updated_at), which is what makes it safe to page on.
--
-- Plain CREATE INDEX, not CONCURRENTLY (precedent 20261112214703). Each build
-- takes a SHARE lock on its table (reads go on, writes wait), and the file
-- runs as one transaction, so every lock is held until the commit. invoices,
-- the most written of the five and the largest, is built last, so its lock
-- is not held through the other four lock waits and builds: writes to it wait
-- only for its own build, which is seconds at today's table sizes.
-- lock_timeout limits only the wait to acquire each lock behind an open
-- write, at 5 s, not the build itself; past it the migration fails whole and
-- is run again (IF NOT EXISTS).
SELECT set_config('lock_timeout', '5s', true);

CREATE INDEX IF NOT EXISTS idx_employees_company_updated_at
  ON public.employees (company_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_suppliers_company_updated_at
  ON public.suppliers (company_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_customers_company_updated_at
  ON public.customers (company_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_supplier_invoices_company_updated_at
  ON public.supplier_invoices (company_id, updated_at, id);

CREATE INDEX IF NOT EXISTS idx_invoices_company_updated_at
  ON public.invoices (company_id, updated_at, id);
