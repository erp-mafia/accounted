-- A sales order, a recurring invoice and a deadline name a customer of their
-- own company, and a self-billing draft a supplier of its own.
-- pg-test: tests/pg/own-company-references.pg.test.ts
--
-- The same key as an invoice's on its customer, and made the same way
-- (20261211062140): the same name and ON DELETE action as the key it
-- replaces, added NOT VALID and validated in 20261211063100, with every lock
-- taken before the first change. The unique keys on customers and suppliers
-- are there already (20261211062140, 20261211062150).
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.sales_orders, public.recurring_invoice_schedules,
        public.deadlines, public.self_billing_drafts, public.customers,
        public.suppliers IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  -- Only the customer is cleared: the order and the deadline stay.
  ALTER TABLE public.sales_orders
    DROP CONSTRAINT sales_orders_customer_id_fkey;
  ALTER TABLE public.sales_orders
    ADD CONSTRAINT sales_orders_customer_id_fkey
    FOREIGN KEY (customer_id, company_id)
    REFERENCES public.customers (id, company_id) ON DELETE SET NULL (customer_id) NOT VALID;

  ALTER TABLE public.recurring_invoice_schedules
    DROP CONSTRAINT recurring_invoice_schedules_customer_id_fkey;
  ALTER TABLE public.recurring_invoice_schedules
    ADD CONSTRAINT recurring_invoice_schedules_customer_id_fkey
    FOREIGN KEY (customer_id, company_id)
    REFERENCES public.customers (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.deadlines
    DROP CONSTRAINT deadlines_customer_id_fkey;
  ALTER TABLE public.deadlines
    ADD CONSTRAINT deadlines_customer_id_fkey
    FOREIGN KEY (customer_id, company_id)
    REFERENCES public.customers (id, company_id) ON DELETE SET NULL (customer_id) NOT VALID;

  ALTER TABLE public.self_billing_drafts
    DROP CONSTRAINT self_billing_drafts_supplier_id_fkey;
  ALTER TABLE public.self_billing_drafts
    ADD CONSTRAINT self_billing_drafts_supplier_id_fkey
    FOREIGN KEY (supplier_id, company_id)
    REFERENCES public.suppliers (id, company_id) ON DELETE CASCADE NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
