-- Validate the platform CHECK constraint re-added NOT VALID in
-- 20261214190100. Separate transaction: the scan runs under SHARE UPDATE
-- EXCLUSIVE, which blocks no reader and no writer, not under the ACCESS
-- EXCLUSIVE lock of the preceding migration. VALIDATE CONSTRAINT only reads
-- the rows; nothing is rewritten, and every existing row holds a platform the
-- list already had.
-- pg-test: tests/pg/payment-feed-connections.pg.test.ts

-- Fail the migration job instead of queueing writes behind a long
-- transaction. Set in the same block as the VALIDATE, so it holds however the
-- runner groups the statements.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.webshop_payouts
    VALIDATE CONSTRAINT webshop_payouts_platform_check;
END;
$$;
