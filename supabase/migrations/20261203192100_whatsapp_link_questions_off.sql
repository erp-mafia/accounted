-- WhatsApp channel: a person can turn off the questions from the company's
-- question list (company_questions) in the chat without pausing the channel.
--
-- whatsapp_phone_links.questions_off_at is set by the chat words
-- "inga frågor" (or the settings panel's switch) and cleared by "frågor".
-- While it is set, no question from the question list is sent to the link;
-- receipts, the questions about a receipt and everything else keep working.
-- It is independent of muted_at (stopp), which pauses the whole channel.
--
-- RLS: whatsapp_phone_links_select_own and whatsapp_phone_links_update_own
-- are row policies on the person's own link, so they already cover the new
-- column. Grants: the table's table-level privileges cover a new column.
--
-- pg-test: covered-by tests/pg/whatsapp-channel.pg.test.ts

-- The webhook writes this table on every inbound message: fail the migration
-- job instead of queueing writes behind a long lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.whatsapp_phone_links
  ADD COLUMN IF NOT EXISTS questions_off_at timestamptz;

COMMENT ON COLUMN public.whatsapp_phone_links.questions_off_at IS
  'When the person turned off the questions from the company question list in WhatsApp; null while they are on. Receipts and everything else keep working.';

NOTIFY pgrst, 'reload schema';
