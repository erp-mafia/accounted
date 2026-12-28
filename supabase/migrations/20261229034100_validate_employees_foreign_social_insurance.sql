-- Validate the two CHECKs added in 20261229034000.
-- Separate transaction: the scans run under SHARE UPDATE EXCLUSIVE, not under
-- the ACCESS EXCLUSIVE locks of the preceding migration. VALIDATE CONSTRAINT
-- only reads the rows; nothing is rewritten.
-- pg-test: covered-by tests/pg/employees-foreign-social-insurance.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.employees
  VALIDATE CONSTRAINT employees_foreign_social_insurance_dates_check;
ALTER TABLE public.salary_run_employees
  VALIDATE CONSTRAINT salary_run_employees_avgifter_category_check;
