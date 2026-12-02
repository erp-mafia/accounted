-- The invoice PDF's layout, chosen under Inställningar > Försäljning > Fakturor.
--
--   standard  the layout every invoice has had: logo left, title right,
--             three columns of dates, seller and buyer; rows on hairlines
--   letter    the customer's name and address top right, as in a letter,
--             the title under the logo, then the dates and the seller; the
--             table between two rules, every row ruled
--   centered  the logo centred, the title and number on one centred line,
--             the three columns as standard; rows striped, no rules
--
-- Every layout prints the same fields (ML 17 kap 24 §) and the same payment
-- area; only the identity band's arrangement and the table's rules differ
-- (lib/invoices/pdf/styles.ts, lib/invoices/pdf-template.tsx). Invoices,
-- credit notes, quotes, proformas and delivery notes share the template.
--
-- ADD COLUMN with a constant DEFAULT fills every existing row without an
-- UPDATE (an UPDATE on company_settings would trip
-- block_migration_reset_source_mutation on reset-source rows).

-- company_settings is read on every request: fail the migration job instead
-- of queueing those reads behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS invoice_layout text NOT NULL DEFAULT 'standard'
    CONSTRAINT company_settings_invoice_layout_check
    CHECK (invoice_layout IN ('standard', 'letter', 'centered'));

COMMENT ON COLUMN public.company_settings.invoice_layout IS
  'The invoice PDF layout: standard (logo left, title right), letter (the customer top right, ruled table) or centered (centred logo, striped table). Every layout prints the same fields.';

NOTIFY pgrst, 'reload schema';
