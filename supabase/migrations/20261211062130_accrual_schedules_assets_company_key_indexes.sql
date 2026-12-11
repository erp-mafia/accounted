-- accrual_schedules and assets: a schedule and an asset by its id and its
-- company, which the keys of 20261211062150 point at.
-- pg-test: covered-by tests/pg/own-company-references.pg.test.ts
--
-- Plain CREATE INDEX, not CONCURRENTLY (precedent 20261211030400): both
-- tables are registers of a few rows per company, so the build is over at
-- once. lock_timeout limits the wait behind an open write to 5 s, not the
-- build; past it the migration fails whole and is run again (IF NOT EXISTS).
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  CREATE UNIQUE INDEX IF NOT EXISTS accrual_schedules_id_company_id_key
    ON public.accrual_schedules (id, company_id);
  CREATE UNIQUE INDEX IF NOT EXISTS assets_id_company_id_key
    ON public.assets (id, company_id);
END;
$$;
