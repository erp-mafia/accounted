-- Validate the foreign keys added NOT VALID in 20261211063020, 20261211063030
-- and 20261211063040.
-- Separate transaction: each scan runs under SHARE UPDATE EXCLUSIVE, not under
-- the ACCESS EXCLUSIVE lock of the preceding migrations. VALIDATE CONSTRAINT
-- only reads the rows; nothing is rewritten.
-- pg-test: tests/pg/own-company-references.pg.test.ts

-- Reads and writes go on meanwhile. Fail the migration job rather than wait
-- long behind another change to one of the tables.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.sales_orders
    VALIDATE CONSTRAINT sales_orders_customer_id_fkey;
  ALTER TABLE public.recurring_invoice_schedules
    VALIDATE CONSTRAINT recurring_invoice_schedules_customer_id_fkey;
  ALTER TABLE public.self_billing_drafts
    VALIDATE CONSTRAINT self_billing_drafts_supplier_id_fkey;
  ALTER TABLE public.deadlines
    VALIDATE CONSTRAINT deadlines_customer_id_fkey;
  ALTER TABLE public.deadlines
    VALIDATE CONSTRAINT deadlines_source_document_id_fkey;
  ALTER TABLE public.cash_accounts
    VALIDATE CONSTRAINT cash_accounts_bank_connection_id_fkey;
  ALTER TABLE public.expense_claims
    VALIDATE CONSTRAINT expense_claims_document_id_fkey;
  ALTER TABLE public.supplier_invoices
    VALIDATE CONSTRAINT supplier_invoices_document_id_fkey;
  ALTER TABLE public.invoice_inbox_items
    VALIDATE CONSTRAINT invoice_inbox_items_document_id_fkey;
END;
$$;
