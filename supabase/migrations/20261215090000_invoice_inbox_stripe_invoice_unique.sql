-- One inbox item per company and Stripe invoice. The billing webhook files a
-- paid subscription invoice into the company's Inkorg
-- (lib/stripe/billing-invoice-inbox.ts): it looks for an item carrying the
-- invoice's id, then calls Stripe, downloads the PDF and archives it before it
-- inserts. Two deliveries of one invoice.paid that overlap (Stripe delivers an
-- event more than once, and a retry can start while the first is still
-- running) both pass the lookup and both insert, so the same expense waits in
-- the Inkorg twice. With this index the second insert fails with 23505 and
-- the webhook answers it as already filed, as it does a later redelivery.
--
-- Keyed on channel_context like the mail_hunt and peppol dedupe indexes, but
-- on the key's presence rather than the source: these items are stored with
-- source 'upload' (inboxSourceForIntake('system')).
--
-- Built CONCURRENTLY so intake keeps writing invoice_inbox_items during the
-- build; the CLI that applies migrations runs it outside the migration's
-- transaction, and a half-built index left by a cancelled run is dropped
-- first (on a normal run the drop finds nothing). As in
-- 20261127161102_journal_entries_spend_item_live_unique, the statement
-- timeout is lifted for the build and restored after, and the drop gives up
-- within seconds instead of holding the table behind a long transaction.
--
-- pg-test: skip a unique index only; no trigger, RPC, policy or constraint changes.

SET statement_timeout = 0;

SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_invoice_inbox_stripe_invoice_unique;

RESET lock_timeout;

CREATE UNIQUE INDEX CONCURRENTLY idx_invoice_inbox_stripe_invoice_unique
  ON public.invoice_inbox_items (company_id, (channel_context->>'stripe_invoice_id'))
  WHERE channel_context ? 'stripe_invoice_id';

RESET statement_timeout;
