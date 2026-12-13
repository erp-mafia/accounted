-- The plain invoice email.
--
-- company_settings.invoice_email_simple: whether the email that carries an
-- ordinary invoice is only the greeting, message and sign-off, without the
-- heading, summary table and payment details the PDF already states
-- (lib/email/invoice-templates.ts). Off by default, so no company's email
-- changes until it turns the setting on.
--
-- ADD COLUMN with a constant DEFAULT fills every existing row without an
-- UPDATE (an UPDATE on company_settings would trip
-- block_migration_reset_source_mutation on reset-source rows).

-- company_settings is read on every request: fail the migration job instead
-- of queueing those reads behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS invoice_email_simple boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.company_settings.invoice_email_simple IS
  'Send ordinary invoices with a plain email: greeting, message and sign-off only, the PDF attached. Off by default.';

NOTIFY pgrst, 'reload schema';
