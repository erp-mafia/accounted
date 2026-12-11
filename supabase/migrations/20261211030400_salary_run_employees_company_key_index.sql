-- salary_run_employees: a payslip by its id and its company, which the
-- payslip keys of 20261211030500 point at.
-- pg-test: covered-by tests/pg/salary-rows-own-company.pg.test.ts
--
-- In a migration of its own, so that the build is done before that one locks
-- the tables. Plain CREATE INDEX, not CONCURRENTLY (precedent
-- 20261207234000): reads go on and writes wait for the build, which is short,
-- since the table holds one row per employee and payroll run. lock_timeout
-- limits the wait behind an open write to 5 s, not the build; past it the
-- migration fails whole and is run again (IF NOT EXISTS).
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  CREATE UNIQUE INDEX IF NOT EXISTS salary_run_employees_id_company_id_key
    ON public.salary_run_employees (id, company_id);
END;
$$;
