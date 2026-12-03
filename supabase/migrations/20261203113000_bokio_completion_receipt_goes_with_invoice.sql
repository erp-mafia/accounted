-- bokio_supplier_completion_entries.invoice_id: NO ACTION -> ON DELETE CASCADE.
-- pg-test: tests/pg/supplier-invoice-delete-rows.pg.test.ts
--
-- A row here is the opt-in Bokio supplier recovery's retry receipt for one
-- invoice: the outcome of its last attempt, the run and when to try again
-- (20260922172815). That migration declared the key with no ON DELETE clause,
-- so a receipt kept its invoice from being deleted. An unbooked, unpaid
-- invoice the recovery had only tried (outcome unmatched_or_ambiguous,
-- nothing written) could not be removed, and the delete answered a
-- foreign-key error instead of a refusal, after deleteSupplierInvoice
-- (lib/supplier-invoices/manage.ts) had already removed the invoice's unsent
-- bank payment drafts.
--
-- The receipt is not räkenskapsinformation: the full archive export leaves it
-- out as a retry receipt, and the completed invoices, the source identities
-- and processing_history are kept elsewhere. Once its invoice is gone it
-- answers nothing, so it goes with the invoice in the same statement. The
-- AFTER DELETE audit trigger on this table (bokio_supplier_entries_audit)
-- still records the row that goes. Whether the invoice may be deleted at all
-- stays with deleteSupplierInvoice and the other keys into supplier_invoices:
-- this changes only what a delete that is allowed takes along.
--
-- Every path that deletes supplier invoices meets this the same way: the
-- sandbox teardown functions already delete the receipts first, and the
-- rollbacks of a just-created invoice never have one.
--
-- One ALTER TABLE, so there is no moment without the key. DROP CONSTRAINT has
-- no IF EXISTS: under another name the old key would stay live beside the new
-- one. The re-add validates the existing rows of this small table, which the
-- outgoing key already guarantees.

-- Dropping and adding the key locks supplier_invoices too (reads and writes),
-- and it is used all day: fail the migration job instead of queueing behind a
-- long transaction.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.bokio_supplier_completion_entries
  DROP CONSTRAINT bokio_supplier_completion_entries_invoice_id_fkey,
  ADD CONSTRAINT bokio_supplier_completion_entries_invoice_id_fkey
    FOREIGN KEY (invoice_id) REFERENCES public.supplier_invoices(id) ON DELETE CASCADE;
