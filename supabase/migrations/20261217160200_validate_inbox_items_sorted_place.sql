SELECT set_config('lock_timeout', '5s', true);

-- Validate the inflow sorter's CHECKs and foreign keys added NOT VALID in
-- 20261217160100.
-- pg-test: skip (validates constraints only; tests/pg/inbox-items-sorted-place.pg.test.ts covers them)
--
-- Separate transaction: the preceding ALTER held its lock only for the
-- catalogue change, and VALIDATE CONSTRAINT here takes SHARE UPDATE
-- EXCLUSIVE (the foreign keys SHARE ROW EXCLUSIVE on the referenced tables),
-- which lets reads and writes of the inbox continue while it scans. Every
-- existing row holds NULL in the new columns, so every row passes; nothing is
-- rewritten.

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
