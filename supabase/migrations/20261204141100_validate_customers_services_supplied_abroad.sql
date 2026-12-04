-- Validate customers_services_supplied_abroad_check, added NOT VALID in
-- 20261204141000. Kept separate so the scan runs under the weaker lock (the
-- split of 20261201231000 / 20261201231100). Every row holds false in the new
-- column, which the CHECK accepts, so the validation cannot fail.
-- pg-test: covered-by tests/pg/customer-services-supplied-abroad.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.customers VALIDATE CONSTRAINT customers_services_supplied_abroad_check;
