-- When Gmail stops announcing new mail in a connected mailbox
-- (src/extensions/general/mail/lib/mail-push.ts): the end of the watch the
-- mail reader asked Accounted Connect's mail family to make (contract
-- MAIL_OPERATIONS.watch, Gmail's users.watch on the INBOX).
--
--   reader_watch_expires_at  the `expiration` Connect answered for the
--                            mailbox's watch; NULL when the reader holds no
--                            watch for it (never made, stopped, or push is
--                            off on the installation)
--
-- A watch is made when the person who connected the mailbox consents to
-- scheduled reading, or by the reader's cron for a consented mailbox
-- without one, renewed by the cron when it ends within two days (Gmail ends
-- a watch after seven), and stopped when the consent is taken back or the
-- mailbox is disconnected. While a mailbox holds a live watch, its mail is
-- read when Gmail announces it (POST /api/extensions/mail/push) and the
-- cron reads it at most hourly. Nothing writes the column unless
-- GMAIL_PUSH_ENABLED is on, and nothing reads it otherwise.
--
-- The table keeps its shape otherwise: RLS on with no policies, written and
-- read by the service role only (20260807090000), so the column needs no
-- grant of its own. A nullable column rewrites nothing.

ALTER TABLE public.mail_connections
  ADD COLUMN IF NOT EXISTS reader_watch_expires_at timestamptz;

COMMENT ON COLUMN public.mail_connections.reader_watch_expires_at IS
  'When Gmail stops announcing new mail in this mailbox: the expiration of the watch the mail reader made through Connect; NULL when it holds none.';

NOTIFY pgrst, 'reload schema';
