-- The size of the company logo on the invoice PDF, chosen under
-- Inställningar > Försäljning > Fakturor.
--
--   small     about three quarters of the standard size
--   standard  the size every invoice has had
--   large     about a third larger than standard
--
-- The logo is always scaled to fit inside its slot, never cropped or
-- stretched; the size picks the slot (lib/invoices/pdf/geometry.ts,
-- LOGO_SLOTS). Invoices, credit notes, quotes, proformas, order
-- confirmations and delivery notes share the template.
--
-- ADD COLUMN with a constant DEFAULT fills every existing row without an
-- UPDATE (an UPDATE on company_settings would trip
-- block_migration_reset_source_mutation on reset-source rows).

-- company_settings is read on every request: fail the migration job instead
-- of queueing those reads behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS invoice_logo_size text NOT NULL DEFAULT 'standard'
    CONSTRAINT company_settings_invoice_logo_size_check
    CHECK (invoice_logo_size IN ('small', 'standard', 'large'));

COMMENT ON COLUMN public.company_settings.invoice_logo_size IS
  'The size of the company logo on the invoice PDF: small, standard or large. The logo is scaled to fit, never cropped.';

NOTIFY pgrst, 'reload schema';
