-- invoice_inbox_items: one item per company for each paid Stripe subscription
-- invoice that src/lib/stripe/billing-invoice-inbox.ts files.
-- pg-test: covered-by tests/pg/invoice-inbox-stripe-invoice-unique.pg.test.ts
--
-- The writer looks for an earlier item and inserts only after a Stripe call,
-- a PDF download and an upload, so two deliveries of the same event at the
-- same moment both find nothing and both insert. The mail-hunt and Peppol
-- channels hold their own ids unique the same way (20260807090100,
-- 20260821170000); the writer reads a unique violation as "already filed".
--
-- The index covers items filed from 2026-12-14 on. An older duplicate, if a
-- race ever made one, stays as it is: the build must not fail on it, and no
-- migration rewrites a company's inbox. An older item is still found by the
-- lookup before the insert, so a later delivery of its invoice files nothing.
--
-- Plain CREATE INDEX, as in 20260904001000: the table is small, so the build
-- takes milliseconds.

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_inbox_stripe_invoice_unique
  ON public.invoice_inbox_items (company_id, (channel_context->>'stripe_invoice_id'))
  WHERE channel_context->>'stripe_invoice_id' IS NOT NULL
    AND created_at >= '2026-12-14 00:00:00+00';
