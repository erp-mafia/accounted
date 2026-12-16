-- The reminder before a momsdeklaration or AGI is due, for a person whose
-- Skatteverket connection needs a new BankID login.
--
-- sendSkvDeclarationReminders (src/extensions/general/skatteverket/lib/
-- declaration-reminder.ts) mails a person, a few days before the company's
-- momsdeklaration or AGI is due, when their own connection to the company
-- can no longer reach Skatteverket without a new BankID login. Before it sends
-- it claims one notification_log row per person and deadline (the company,
-- the deadline type and the tax period, hashed to a uuid) and sends only when
-- its insert won. This partial unique index makes the claim atomic: a run
-- that repeats, or two that overlap, never mails the same person twice about
-- the same deadline. A send the provider refused deletes its claims, so the
-- next day's run tries again.
--
-- The type list is the newest redefinition's (20261031224300) with
-- 'skv_declaration_reminder' added, the same drop-and-recreate pattern.
-- Vercel ships the code before CI applies this: until then the claim insert
-- answers 23514, nothing is sent, and the next day's run picks the deadline
-- up while it is still inside the window.

ALTER TABLE public.notification_log
  DROP CONSTRAINT IF EXISTS notification_log_notification_type_check;
ALTER TABLE public.notification_log
  ADD CONSTRAINT notification_log_notification_type_check
  CHECK (notification_type IN (
    'tax_deadline',
    'invoice_due',
    'invoice_overdue',
    'period_locked',
    'period_year_closed',
    'invoice_sent',
    'receipt_extracted',
    'receipt_matched',
    'missing_underlag',
    'skv_kvittens',
    'skv_connection_expired',
    'payment_failed',
    'skv_declaration_reminder'
  )) NOT VALID;
ALTER TABLE public.notification_log
  VALIDATE CONSTRAINT notification_log_notification_type_check;

-- Plain CREATE INDEX (not CONCURRENTLY): migrations run inside a transaction.
-- No row of the type exists yet, so the build cannot fail on a duplicate.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_log_skv_declaration_reminder_dedup
  ON public.notification_log (user_id, reference_id)
  WHERE notification_type = 'skv_declaration_reminder';

NOTIFY pgrst, 'reload schema';
