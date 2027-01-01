-- The email text written for one invoice.
--
-- invoices.email_subject / email_body: the subject and message a person wrote
-- on the editor's Mejl tab ("Ändra text för den här fakturan"). They lived only
-- in the open editor, so saving the draft dropped them and the send dialog
-- showed the company's text again. NULL uses the company's text, else the
-- stock text (lib/email/invoice-templates.ts). Placeholders are stored as
-- written and filled in by the send.
--
-- Nullable columns without a default: no row is rewritten, and the code that
-- does not know them yet is unaffected.

-- invoices is read on every page: fail the migration job instead of queueing
-- those reads behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS email_subject text NULL,
  ADD COLUMN IF NOT EXISTS email_body text NULL;

COMMENT ON COLUMN public.invoices.email_subject IS
  'The subject written for this invoice''s email, placeholders left in. NULL uses the company''s text, else the stock text.';
COMMENT ON COLUMN public.invoices.email_body IS
  'The message written for this invoice''s email, placeholders left in. NULL uses the company''s text, else the stock text.';

NOTIFY pgrst, 'reload schema';
