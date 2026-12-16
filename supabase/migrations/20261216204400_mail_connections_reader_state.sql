-- What the mail reader keeps per connected mailbox
-- (src/extensions/general/mail/lib/mail-reader.ts): where in the mailbox it
-- is, when it last read, what last went wrong, when it may read again, and
-- which run holds the mailbox right now.
--
-- The reader pulls received mail from Accounted Connect's mail family
-- (packages/connect-contract, MAIL_OPERATIONS) every 15 minutes, only for a
-- company the mail_reader switch names (lib/company-features), and files the
-- business mail through the Inkorg's mailbox door.
--
--   reader_cursor           the `nextCursor` of the last answer whose chosen
--                           mails were all filed; NULL before the first read
--                           and after Connect refused the cursor
--   reader_last_read_at     when a read last ended with everything filed
--   reader_last_error_code  the last refusal or failure that stopped a read
--                           (a Connect code, or the reader's own); NULL after
--                           a read that ended well. A grant that needs a
--                           person is not kept here: the row's status and
--                           last_error_code say that, as they always have
--   reader_last_error_at    when that happened
--   reader_next_read_at     no read before this instant: the provider's
--                           Retry-After, or the Inkorg's minute quota
--   reader_lease_until      a run holds the mailbox until this instant, so
--                           two runs never read it at once. Claimed with one
--                           conditional UPDATE (reader_lease_until <= now()),
--                           as digital_mailbox_connections.receive_sync_lease_until
--                           (20261202021500); 'epoch' means free
--
-- The table keeps its shape otherwise: RLS on with no policies, written and
-- read by the service role only (20260807090000), so the new columns need no
-- grant of their own. Adding nullable columns and one with a constant default
-- rewrites nothing.

ALTER TABLE public.mail_connections
  ADD COLUMN IF NOT EXISTS reader_cursor text,
  ADD COLUMN IF NOT EXISTS reader_last_read_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_last_error_code text,
  ADD COLUMN IF NOT EXISTS reader_last_error_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_next_read_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_lease_until timestamptz NOT NULL DEFAULT 'epoch';

-- The cursor is Connect's opaque position, at most 512 characters by the
-- contract (mailCursorSchema); an empty one is no position at all.
ALTER TABLE public.mail_connections
  ADD CONSTRAINT mail_connections_reader_cursor_length
  CHECK (reader_cursor IS NULL OR char_length(reader_cursor) BETWEEN 1 AND 512);

COMMENT ON COLUMN public.mail_connections.reader_cursor IS
  'Connect mail family: the nextCursor of the last answer the mail reader filed in full; NULL before the first read or after CONNECTOR_MAIL_CURSOR_INVALID.';
COMMENT ON COLUMN public.mail_connections.reader_last_read_at IS
  'When a mail reader run last ended a read with every chosen mail filed.';
COMMENT ON COLUMN public.mail_connections.reader_last_error_code IS
  'The refusal or failure that last stopped a mail reader read; NULL after a read that ended well.';
COMMENT ON COLUMN public.mail_connections.reader_last_error_at IS
  'When reader_last_error_code was recorded.';
COMMENT ON COLUMN public.mail_connections.reader_next_read_at IS
  'The mail reader reads this mailbox no earlier than this: a Retry-After from the provider or the Inkorg quota.';
COMMENT ON COLUMN public.mail_connections.reader_lease_until IS
  'A mail reader run holds this mailbox until this instant: no other run reads it before then. Claimed atomically by src/extensions/general/mail/lib/mail-reader-state.ts; epoch means free.';

NOTIFY pgrst, 'reload schema';
