-- Validate the two platform CHECK constraints re-added NOT VALID in
-- 20261216193100. Separate transaction: the scan runs under SHARE UPDATE
-- EXCLUSIVE, which blocks no reader and no writer, not under the ACCESS
-- EXCLUSIVE lock of the preceding migration. VALIDATE CONSTRAINT only reads
-- the rows, and every existing one holds a platform the lists already had.
-- pg-test: tests/pg/nyehandel-connections.pg.test.ts

-- webshop_orders is written by every store sync: fail the migration job
-- instead of queueing writes behind a long transaction. Set in the same block
-- as the VALIDATE, so it holds however the runner groups the statements.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.webshop_orders
    VALIDATE CONSTRAINT webshop_orders_platform_check;
  ALTER TABLE public.webshop_store_settings
    VALIDATE CONSTRAINT webshop_store_settings_platform_check;
END;
$$;
