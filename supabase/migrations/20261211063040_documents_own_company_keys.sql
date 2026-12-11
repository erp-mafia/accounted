-- An inbox item, a supplier invoice, an expense claim and a deadline name a
-- document of their own company.
-- pg-test: tests/pg/own-company-references.pg.test.ts
--
-- The same key as an invoice's on its customer, and made the same way
-- (20261211062140): the same name and ON DELETE action as the key it
-- replaces, added NOT VALID and validated in 20261211063100, with every lock
-- taken before the first change.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.invoice_inbox_items, public.supplier_invoices,
        public.expense_claims, public.deadlines, public.document_attachments IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  ALTER TABLE public.invoice_inbox_items
    DROP CONSTRAINT invoice_inbox_items_document_id_fkey;
  ALTER TABLE public.supplier_invoices
    DROP CONSTRAINT supplier_invoices_document_id_fkey;
  ALTER TABLE public.expense_claims
    DROP CONSTRAINT expense_claims_document_id_fkey;
  ALTER TABLE public.deadlines
    DROP CONSTRAINT deadlines_source_document_id_fkey;

  -- What the keys point at: the index is built (20261211063010), so attaching
  -- it reads no rows. The one it replaces goes.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'document_attachments_company_id_id_key'
      AND conrelid = 'public.document_attachments'::regclass
  ) THEN
    ALTER TABLE public.document_attachments
      ADD CONSTRAINT document_attachments_company_id_id_key
      UNIQUE USING INDEX document_attachments_company_id_id_key;
  END IF;
  DROP INDEX IF EXISTS public.idx_document_attachments_company_id_id;

  -- Only the document is cleared: what carried it stays.
  ALTER TABLE public.invoice_inbox_items
    ADD CONSTRAINT invoice_inbox_items_document_id_fkey
    FOREIGN KEY (document_id, company_id)
    REFERENCES public.document_attachments (id, company_id)
    ON DELETE SET NULL (document_id) NOT VALID;
  ALTER TABLE public.supplier_invoices
    ADD CONSTRAINT supplier_invoices_document_id_fkey
    FOREIGN KEY (document_id, company_id)
    REFERENCES public.document_attachments (id, company_id)
    ON DELETE SET NULL (document_id) NOT VALID;
  ALTER TABLE public.expense_claims
    ADD CONSTRAINT expense_claims_document_id_fkey
    FOREIGN KEY (document_id, company_id)
    REFERENCES public.document_attachments (id, company_id)
    ON DELETE SET NULL (document_id) NOT VALID;

  -- A deadline read from a document goes with it.
  ALTER TABLE public.deadlines
    ADD CONSTRAINT deadlines_source_document_id_fkey
    FOREIGN KEY (source_document_id, company_id)
    REFERENCES public.document_attachments (id, company_id) ON DELETE CASCADE NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
