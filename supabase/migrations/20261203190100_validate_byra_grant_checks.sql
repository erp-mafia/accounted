-- Validate the two capability_grants CHECKs 20261203190000 added NOT VALID.
-- Kept separate so the scans run under the weaker lock (the split of
-- 20261203103100 / 20261203103200). Neither can fail: the source list only
-- grows, and no row has source 'byra' before the code that writes it runs.
-- pg-test: covered-by tests/pg/byra-company-payers.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.capability_grants VALIDATE CONSTRAINT capability_grants_source_check;

ALTER TABLE public.capability_grants VALIDATE CONSTRAINT capability_grants_byra_on_company;
