-- The seller's org number on invoices to private persons.
--
-- company_settings.invoice_show_org_number: whether invoice documents and
-- mails to a private person print the seller's org number. For an enskild
-- firma it is the owner's personnummer. Only an enskild firma without VAT
-- registration may turn it off (lib/invoices/seller-org-number.ts); for every
-- other company the column changes nothing. On by default, so no company's
-- invoice changes until it turns the setting off.
--
-- ADD COLUMN with a constant DEFAULT fills every existing row without an
-- UPDATE (an UPDATE on company_settings would trip
-- block_migration_reset_source_mutation on reset-source rows).

-- company_settings is read on every request: fail the migration job instead
-- of queueing those reads behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS invoice_show_org_number boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.company_settings.invoice_show_org_number IS
  'Print the seller''s org number on invoices and mails to private persons. Only an enskild firma without VAT registration may turn it off.';

NOTIFY pgrst, 'reload schema';
