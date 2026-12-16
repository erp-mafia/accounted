-- What the mail reader keeps per connected mailbox
-- (src/extensions/general/mail/lib/mail-reader.ts): whether the person who
-- connected it agreed to scheduled reading, where in the mailbox it is, when
-- it last tried and last read, what last went wrong, the mails that keep
-- failing, when it may read again, and which run holds the mailbox now.
--
-- The reader pulls received mail from Accounted Connect's mail family
-- (packages/connect-contract, MAIL_OPERATIONS) every 15 minutes, only for a
-- company the mail_reader switch names (lib/company-features) and only from
-- a mailbox whose reader_consented_at is set, and files the business mail
-- through the Inkorg's mailbox door.
--
--   reader_consented_at     when the person who connected the mailbox agreed
--                           to it being read on a schedule. NULL = never read
--                           by the reader, whatever the company switch says.
--                           Nothing sets it yet: the consent comes with the
--                           new privacy text
--   reader_cursor           the `nextCursor` of the last answer whose chosen
--                           mails were all handled; NULL before the first
--                           read and after Connect refused the cursor
--   reader_last_read_at     when a read last ended with everything handled
--   reader_last_attempt_at  when a run last claimed the mailbox: the order
--                           mailboxes are read in, so a stuck one never goes
--                           first every run
--   reader_last_error_code  the last refusal or failure that stopped a read
--                           (a Connect code, or the reader's own); NULL after
--                           a read that ended well. The reader's own: the
--                           shared status and last_error_code, which the
--                           receipt hunt and Hem read, change only when
--                           Google refuses the grant
--   reader_last_error_at    when that happened
--   reader_next_read_at     no read before this instant: a Retry-After, the
--                           Inkorg's quota, or a pause after a refusal
--   reader_failures         attempts so far of chosen mails that failed to
--                           file, by the provider's message id; a mail is
--                           given up (recorded as not filed) after a few
--   reader_newest_filed_at  when the provider received the newest mail the
--                           reader filed: where a read starts again after
--                           Connect refused the cursor
--   reader_page_filed       the message ids of the held answer the reader
--                           already filed or gave up, so reading that answer
--                           again files none of them twice; emptied when the
--                           cursor moves. A mail the receipt hunt met first
--                           keeps the hunt's arrival, so the arrival alone
--                           cannot say the reader filed it
--   reader_lease_until      a run holds the mailbox until this instant, so
--                           two runs never read it at once. Claimed with one
--                           conditional UPDATE (reader_lease_until <= now()),
--                           as digital_mailbox_connections.receive_sync_lease_until
--                           (20261202021500); 'epoch' means free
--
-- The table keeps its shape otherwise: RLS on with no policies, written and
-- read by the service role only (20260807090000), so the new columns need no
-- grant of their own. Adding nullable columns and columns with a constant
-- default rewrites nothing.

ALTER TABLE public.mail_connections
  ADD COLUMN IF NOT EXISTS reader_consented_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_cursor text,
  ADD COLUMN IF NOT EXISTS reader_last_read_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_last_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_last_error_code text,
  ADD COLUMN IF NOT EXISTS reader_last_error_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_next_read_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_failures jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS reader_newest_filed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reader_page_filed text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS reader_lease_until timestamptz NOT NULL DEFAULT 'epoch';

-- The cursor is Connect's opaque position, at most 512 characters by the
-- contract (mailCursorSchema); an empty one is no position at all. The
-- failures are an object of counts by message id, and the held answer's
-- filed ids are at most one answer's worth (MAIL_MESSAGES_PAGE_MAX). Added
-- only when missing, like the columns, so the file can run again.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.mail_connections'::regclass
       AND conname = 'mail_connections_reader_cursor_length'
  ) THEN
    ALTER TABLE public.mail_connections
      ADD CONSTRAINT mail_connections_reader_cursor_length
      CHECK (reader_cursor IS NULL OR char_length(reader_cursor) BETWEEN 1 AND 512);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.mail_connections'::regclass
       AND conname = 'mail_connections_reader_failures_object'
  ) THEN
    ALTER TABLE public.mail_connections
      ADD CONSTRAINT mail_connections_reader_failures_object
      CHECK (jsonb_typeof(reader_failures) = 'object');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.mail_connections'::regclass
       AND conname = 'mail_connections_reader_page_filed_bounded'
  ) THEN
    ALTER TABLE public.mail_connections
      ADD CONSTRAINT mail_connections_reader_page_filed_bounded
      CHECK (cardinality(reader_page_filed) <= 100);
  END IF;
END
$$;

COMMENT ON COLUMN public.mail_connections.reader_consented_at IS
  'When the person who connected the mailbox agreed to scheduled reading by the mail reader; NULL = never read on a schedule.';
COMMENT ON COLUMN public.mail_connections.reader_cursor IS
  'Connect mail family: the nextCursor of the last answer the mail reader handled in full; NULL before the first read or after CONNECTOR_MAIL_CURSOR_INVALID.';
COMMENT ON COLUMN public.mail_connections.reader_last_read_at IS
  'When a mail reader run last ended a read with every chosen mail handled.';
COMMENT ON COLUMN public.mail_connections.reader_last_attempt_at IS
  'When a mail reader run last claimed this mailbox; mailboxes are read oldest attempt first.';
COMMENT ON COLUMN public.mail_connections.reader_last_error_code IS
  'The refusal or failure that last stopped a mail reader read; NULL after a read that ended well.';
COMMENT ON COLUMN public.mail_connections.reader_last_error_at IS
  'When reader_last_error_code was recorded.';
COMMENT ON COLUMN public.mail_connections.reader_next_read_at IS
  'The mail reader reads this mailbox no earlier than this: a Retry-After, the Inkorg quota, or a pause after a refusal.';
COMMENT ON COLUMN public.mail_connections.reader_failures IS
  'Attempts so far of chosen mails that failed to file, by provider message id; given up after a few.';
COMMENT ON COLUMN public.mail_connections.reader_newest_filed_at IS
  'When the provider received the newest mail the mail reader filed; a read restarts from a margin before it.';
COMMENT ON COLUMN public.mail_connections.reader_page_filed IS
  'Message ids of the held answer the mail reader already filed or gave up; emptied when the cursor moves.';
COMMENT ON COLUMN public.mail_connections.reader_lease_until IS
  'A mail reader run holds this mailbox until this instant: no other run reads it before then. Claimed atomically by src/extensions/general/mail/lib/mail-reader-state.ts; epoch means free.';

NOTIFY pgrst, 'reload schema';
