-- The company logo in the invoice email.
--
-- company_settings.invoice_email_show_logo: whether the email that carries an
-- invoice (or another document the invoice email sends) shows the company's
-- uploaded logo (company_settings.logo_url) under the sign-off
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
  ADD COLUMN IF NOT EXISTS invoice_email_show_logo boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.company_settings.invoice_email_show_logo IS
  'Show the company logo (logo_url) under the sign-off of the invoice email. Off by default.';

NOTIFY pgrst, 'reload schema';
