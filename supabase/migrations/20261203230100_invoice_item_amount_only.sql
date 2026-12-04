-- A row that prints only its description and amount on the invoice.
--
-- invoice_items.amount_only: the invoice PDF prints the row without its
-- quantity, unit and unit price (a fixed price, or work as per an attached
-- specification). The row is still stored as quantity 1 at its price, so the
-- verifikat, the VAT and the Peppol e-invoice are unchanged. The application
-- accepts the mark only at quantity 1 without a discount, where the printed
-- amount is the unit price excluding VAT (ML 17 kap 24 § p.9), and the PDF
-- hides the columns only then (lib/invoices/amount-only-line.ts).
--
-- Off for every existing row: no issued invoice changes. ADD COLUMN with a
-- constant DEFAULT fills them without an UPDATE.

-- invoice_items is written on every invoice save: fail the migration job
-- instead of queueing those writes behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.invoice_items
  ADD COLUMN IF NOT EXISTS amount_only boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.invoice_items.amount_only IS
  'Print the row with its description and amount only, without quantity, unit and unit price. Accepted at quantity 1 without a discount (lib/invoices/amount-only-line.ts).';

NOTIFY pgrst, 'reload schema';
