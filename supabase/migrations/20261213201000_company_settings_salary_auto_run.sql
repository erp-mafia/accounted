-- company_settings: create the month's salary run by itself before payday
-- (payroll plan, phase 1).
--
-- salary_auto_run_days_before: how many days before the company's payday
-- (salary_pay_day) a draft run for the payday's month is created when the
-- company has none, 1 to 20. NULL: off, the default; runs are started by a
-- person or an agent as before.
--
-- salary_auto_run_by: the person the run is created as (salary_runs.user_id
-- is NOT NULL), recorded by the settings save that turns it on or changes
-- it. The daily job (app/api/salary/auto-runs/cron, lib/salary/auto-run.ts)
-- creates nothing for a company whose person no longer writes in it: a
-- departed member, or an erased account (which keeps its tombstone
-- auth.users row, so the reference stays; the company keeps its
-- configuration, tests/pg/account-erasure.pg.test.ts RETAINED). A hard delete
-- of the user empties it.
--
-- The run is a draft: nothing is calculated, approved, paid or booked by
-- itself. company_settings policies and grants cover the new columns as
-- they cover the table.
--
-- pg-test: covered-by tests/pg/company-settings-salary-auto-run.pg.test.ts

SET lock_timeout = '5s';

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS salary_auto_run_days_before smallint
    CONSTRAINT company_settings_salary_auto_run_days_before_check
      CHECK (salary_auto_run_days_before BETWEEN 1 AND 20),
  ADD COLUMN IF NOT EXISTS salary_auto_run_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.company_settings.salary_auto_run_days_before IS
  'Days before salary_pay_day a draft salary run for the payday''s month is created when the company has none (1-20). Null: off.';
COMMENT ON COLUMN public.company_settings.salary_auto_run_by IS
  'The person an automatic salary run is created as: who turned it on or last changed it. Nothing is created once they no longer write in the company.';

NOTIFY pgrst, 'reload schema';
