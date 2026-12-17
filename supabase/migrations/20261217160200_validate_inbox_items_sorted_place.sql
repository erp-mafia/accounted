SELECT set_config('lock_timeout', '5s', true);

-- Validate the inflow sorter's CHECKs and foreign keys added NOT VALID in
-- 20261217160100.
-- pg-test: skip (validates constraints only; tests/pg/inbox-items-sorted-place.pg.test.ts covers them)
--
-- Separate transaction: the preceding ALTER held its locks only for the
-- catalogue change. VALIDATE CONSTRAINT here takes SHARE UPDATE EXCLUSIVE on
-- invoice_inbox_items, and a foreign key's validation ROW SHARE on the table
-- it references (supplier_invoices, auth.users), so reads and writes of all
-- three continue while it scans. Every existing row holds NULL in the new
-- columns, so every row passes; nothing is rewritten.

ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_sorted_as_check;
ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_sort_confidence_check;
ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_sort_reason_check;
ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_sort_decision_whole_check;
ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_concerns_link_check;
ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_handled_check;
ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_concerns_supplier_invoice_id_fkey;
ALTER TABLE public.invoice_inbox_items
  VALIDATE CONSTRAINT invoice_inbox_items_handled_by_fkey;
