-- Validate the avgifter_category CHECK re-added in 20261220180537.
-- Separate transaction: the scan runs under SHARE UPDATE EXCLUSIVE, not under
-- the ACCESS EXCLUSIVE lock of the preceding migration. VALIDATE CONSTRAINT
-- only reads the rows; nothing is rewritten.
-- pg-test: covered-by tests/pg/employees-sports-compensation.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.salary_run_employees
  VALIDATE CONSTRAINT salary_run_employees_avgifter_category_check;
