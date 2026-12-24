-- Validates chart_of_accounts_default_vat_treatment_check, which
-- 20261223161507 replaced with a superset ('foreign_registration' on class 3).
-- pg-test: covered-by tests/pg/vat-registrations.pg.test.ts
--
-- In a file of its own: validating reads every row, but under a lock that
-- blocks neither readers nor writers. Every existing row met the narrower
-- check, so none can fail this one.

ALTER TABLE public.chart_of_accounts
  VALIDATE CONSTRAINT chart_of_accounts_default_vat_treatment_check;
