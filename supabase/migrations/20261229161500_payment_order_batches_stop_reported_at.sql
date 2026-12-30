-- When a company's streak of stopped signings was told to the people who run
-- the service (lib/payments/orders/stopped-signings.ts).
-- pg-test: tests/pg/payment-orders.pg.test.ts
--
-- One mail per streak: the status cron claims the streak's first stopped
-- signing by setting stop_reported_at while it is null, and sends only when
-- its update returned the row. A mail the provider refused sets it back to
-- null. Null on every other signing.
--
-- Nullable without a default, so no existing row is rewritten. The table's
-- grants cover it: members read, only the service role writes.

-- The signing reads and writes this table while a person waits: fail the
-- migration job instead of queueing them behind its lock.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.payment_order_batches
  ADD COLUMN IF NOT EXISTS stop_reported_at timestamptz;

COMMENT ON COLUMN public.payment_order_batches.stop_reported_at IS
  'When the streak of stopped signings that began with this one was mailed to the support address; null when it was not. Set once per streak by the status cron (lib/payments/orders/stopped-signings.ts).';

NOTIFY pgrst, 'reload schema';
