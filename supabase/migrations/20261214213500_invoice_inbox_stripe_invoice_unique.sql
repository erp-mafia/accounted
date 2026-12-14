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
-- A duplicate a race made on or after 2026-12-14 but before this migration
-- runs would fail the build too, and a failed migration blocks every later
-- one. So the index leaves out, by id, every such copy but the first of its
-- invoice; with none (a fresh database, and production when this was
-- written) it leaves out nothing. Ids, not a later start time: an insert
-- whose transaction began before the newest copy is stamped with that
-- earlier time, and a later start would let it past the index. The table is
-- locked against writes for the check and the build, so no duplicate lands
-- between them.
--
-- Plain CREATE INDEX, as in 20260904001000: the check and the build each
-- read the table once under the lock, which holds inbox writes for seconds,
-- not minutes. lock_timeout caps the wait for the lock at 5 s: past it the
-- migration fails and runs again, rather than queueing every inbox write
-- behind a long transaction.

SELECT set_config('lock_timeout', '5s', true);

DO $$
DECLARE
  spare uuid[];
BEGIN
  LOCK TABLE public.invoice_inbox_items IN SHARE MODE;

  SELECT array_agg(d.id ORDER BY d.id)
    INTO spare
    FROM (
      SELECT i.id,
             row_number() OVER (
               PARTITION BY i.company_id, i.channel_context->>'stripe_invoice_id'
               ORDER BY i.created_at, i.id
             ) AS n
        FROM public.invoice_inbox_items i
       WHERE i.channel_context->>'stripe_invoice_id' IS NOT NULL
         AND i.created_at >= '2026-12-14 00:00:00+00'
    ) d
   WHERE d.n > 1;

  EXECUTE format(
    $sql$CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_inbox_stripe_invoice_unique
      ON public.invoice_inbox_items (company_id, (channel_context->>'stripe_invoice_id'))
      WHERE channel_context->>'stripe_invoice_id' IS NOT NULL
        AND created_at >= '2026-12-14 00:00:00+00'::timestamptz%s$sql$,
    CASE WHEN spare IS NULL THEN '' ELSE format(' AND id <> ALL (%L::uuid[])', spare) END
  );
END $$;
