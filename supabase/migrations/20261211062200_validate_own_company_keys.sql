-- Validate the foreign keys added NOT VALID in 20261211062140 and
-- 20261211062150.
-- Separate transaction: each scan runs under SHARE UPDATE EXCLUSIVE, not under
-- the ACCESS EXCLUSIVE lock of the preceding migrations. VALIDATE CONSTRAINT
-- only reads the rows; nothing is rewritten.
-- pg-test: tests/pg/own-company-references.pg.test.ts

-- Reads and writes go on meanwhile. Fail the migration job rather than wait
-- long behind another change to one of the tables.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.invoices
    VALIDATE CONSTRAINT invoices_customer_id_fkey;
  ALTER TABLE public.supplier_invoices
    VALIDATE CONSTRAINT supplier_invoices_supplier_id_fkey;
  ALTER TABLE public.accrual_schedule_installments
    VALIDATE CONSTRAINT accrual_schedule_installments_schedule_id_fkey;
  ALTER TABLE public.depreciation_schedules
    VALIDATE CONSTRAINT depreciation_schedules_asset_id_fkey;
END;
$$;
