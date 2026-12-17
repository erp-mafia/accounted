-- Mail push on a connected mailbox (src/extensions/general/mail/lib/mail-push.ts):
-- the watch the mail reader asked Accounted Connect's mail family to make
-- (contract MAIL_OPERATIONS.watch, Gmail's users.watch on the INBOX), and
-- what the announcements Gmail then sends have said.
--
--   reader_watch_expires_at  the `expiration` Connect answered for the
--                            mailbox's watch; NULL when the reader holds no
--                            watch for it (never made, stopped, its grant
--                            saved again or parked, or push is off on the
--                            installation)
--   reader_last_push_at      when a verified announcement last named the
--                            mailbox: the proof that announcements arrive.
--                            The cron reads a watched mailbox hourly only
--                            while this is recent, every 15 minutes
--                            otherwise
--   reader_push_pending_at   an announcement no read has covered yet; set
--                            by the announcement that found none, cleared
--                            by the next read's claim. Announcements that
--                            find it set start no read of their own, so a
--                            burst of them is one read
--
-- A watch is made when the person who connected the mailbox consents to
-- scheduled reading, or by the reader's cron for a consented mailbox
-- without one, renewed by the cron when it ends within two days (Gmail ends
-- a watch after seven), and stopped when the consent is taken back or the
-- mailbox is disconnected. Nothing writes these columns unless
-- GMAIL_PUSH_ENABLED is on, and nothing reads them otherwise.
--
-- The table keeps its shape otherwise: RLS on with no policies, written and
-- read by the service role only (20260807090000), so the columns need no
-- grant of their own. Nullable columns rewrite nothing.

ALTER TABLE public.mail_connections
  ADD COLUMN IF NOT EXISTS reader_watch_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_last_push_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_push_pending_at timestamptz;

COMMENT ON COLUMN public.mail_connections.reader_watch_expires_at IS
  'When Gmail stops announcing new mail in this mailbox: the expiration of the watch the mail reader made through Connect; NULL when it holds none.';
COMMENT ON COLUMN public.mail_connections.reader_last_push_at IS
  'When a verified push announcement last named this mailbox; the cron reads a watched mailbox hourly only while this is recent.';
COMMENT ON COLUMN public.mail_connections.reader_push_pending_at IS
  'A push announcement no read has covered yet; cleared by the next read''s claim of the mailbox.';

NOTIFY pgrst, 'reload schema';
