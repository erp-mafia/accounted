-- Validate customers_peppol_id_check, added NOT VALID in 20261201231000.
-- Kept separate so the scan runs under the weaker lock (the split of
-- 20261128013000 / 20261128013100). Every row holds NULL in the new column,
-- which the CHECK accepts, so the validation cannot fail.
-- pg-test: covered-by tests/pg/customer-peppol-id.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.customers VALIDATE CONSTRAINT customers_peppol_id_check;
