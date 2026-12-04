-- The invoice's project on the invoice PDF.
--
-- company_settings.invoice_show_project: whether the invoice PDF prints the
-- invoice's project (dimension 6 in invoices.default_dimensions, its code and
-- its name from the dimension register) as its own row under Vår referens in
-- the seller's block. Off by default, like invoice_show_article_number, so no
-- company's invoice layout changes until it turns the setting on.
--
-- ADD COLUMN with a constant DEFAULT fills every existing row without an
-- UPDATE (an UPDATE on company_settings would trip
-- block_migration_reset_source_mutation on reset-source rows).

-- company_settings is read on every request: fail the migration job instead
-- of queueing those reads behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS invoice_show_project boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.company_settings.invoice_show_project IS
  'Print the invoice''s project (code and name) as its own row under Vår referens on the invoice PDF.';

NOTIFY pgrst, 'reload schema';
