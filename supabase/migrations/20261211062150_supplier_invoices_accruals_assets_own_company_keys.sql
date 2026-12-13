-- A supplier invoice names a supplier of its own company, a periodisering's
-- month the periodisering it belongs to in that company, and a planned
-- depreciation an asset of that company.
-- pg-test: tests/pg/own-company-references.pg.test.ts
--
-- The same key as an invoice's on its customer, and made the same way
-- (20261211062140): the same name and ON DELETE action as the key it
-- replaces, added NOT VALID and validated in 20261211062200, with every lock
-- taken before the first change. What the keys point at is built
-- (20261211062120, 20261211062130), so attaching it reads no rows.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.supplier_invoices, public.suppliers,
        public.accrual_schedule_installments, public.accrual_schedules,
        public.depreciation_schedules, public.assets IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  -- The supplier of a supplier invoice.
  ALTER TABLE public.supplier_invoices
    DROP CONSTRAINT supplier_invoices_supplier_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'suppliers_id_company_id_key'
      AND conrelid = 'public.suppliers'::regclass
  ) THEN
    ALTER TABLE public.suppliers
      ADD CONSTRAINT suppliers_id_company_id_key
      UNIQUE USING INDEX suppliers_id_company_id_key;
  END IF;
  ALTER TABLE public.supplier_invoices
    ADD CONSTRAINT supplier_invoices_supplier_id_fkey
    FOREIGN KEY (supplier_id, company_id)
    REFERENCES public.suppliers (id, company_id) ON DELETE RESTRICT NOT VALID;

  -- The periodisering a month of it belongs to.
  ALTER TABLE public.accrual_schedule_installments
    DROP CONSTRAINT accrual_schedule_installments_schedule_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'accrual_schedules_id_company_id_key'
      AND conrelid = 'public.accrual_schedules'::regclass
  ) THEN
    ALTER TABLE public.accrual_schedules
      ADD CONSTRAINT accrual_schedules_id_company_id_key
      UNIQUE USING INDEX accrual_schedules_id_company_id_key;
  END IF;
  ALTER TABLE public.accrual_schedule_installments
    ADD CONSTRAINT accrual_schedule_installments_schedule_id_fkey
    FOREIGN KEY (schedule_id, company_id)
    REFERENCES public.accrual_schedules (id, company_id) ON DELETE CASCADE NOT VALID;

  -- The asset a planned depreciation is of.
  ALTER TABLE public.depreciation_schedules
    DROP CONSTRAINT depreciation_schedules_asset_id_fkey;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'assets_id_company_id_key'
      AND conrelid = 'public.assets'::regclass
  ) THEN
    ALTER TABLE public.assets
      ADD CONSTRAINT assets_id_company_id_key
      UNIQUE USING INDEX assets_id_company_id_key;
  END IF;
  ALTER TABLE public.depreciation_schedules
    ADD CONSTRAINT depreciation_schedules_asset_id_fkey
    FOREIGN KEY (asset_id, company_id)
    REFERENCES public.assets (id, company_id) ON DELETE CASCADE NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
