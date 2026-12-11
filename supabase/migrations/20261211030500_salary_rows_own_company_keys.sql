-- Salary rows name an employee and a payslip of their own company, and a
-- payslip a run of its own company.
-- pg-test: tests/pg/salary-rows-own-company.pg.test.ts
--
-- Same-company integrity by construction (the dimensions pattern), as
-- employee_recurring_lines (20260902140000), payment_orders (20261027100000)
-- and employee_logins (20261207003000) have it: the key holds the row's
-- company_id beside what it names.
--
--   (employee_id, company_id) -> employees (id, company_id):
--     salary_run_employees, salary_absence_days, salary_worked_days,
--     salary_payslip_deliveries, salary_payslip_links, employee_benefits,
--     employee_opening_balances, employee_vacation_balances, mileage_trips
--   (salary_run_employee_id, company_id) -> salary_run_employees (id, company_id):
--     salary_line_items, salary_absence_days, salary_worked_days
--   (salary_run_id, company_id) -> salary_runs (id, company_id):
--     salary_run_employees
--
-- Each key replaces the one on the id alone, with the same name and the same
-- ON DELETE action: what is removed takes the same rows along as before, and
-- a refusal names the same constraint. Replaced, not added beside it: with
-- two keys between two tables PostgREST refuses the embeds the app reads
-- them with, employee:employees(...) and line_items:salary_line_items(...)
-- (PGRST201).
--
-- The keys are added NOT VALID, so this migration scans nothing: new rows are
-- checked at once, and 20261211030600 validates the existing ones in its own
-- transaction. Dropping a key locks both its tables for a moment: fail the
-- migration job instead of queueing reads and writes behind a long lock.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- What the payslip keys point at: the index is built (20261211030400), so
  -- attaching it reads no rows. employees and salary_runs have theirs
  -- (20260902140000, 20261027100000).
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'salary_run_employees_id_company_id_key'
      AND conrelid = 'public.salary_run_employees'::regclass
  ) THEN
    ALTER TABLE public.salary_run_employees
      ADD CONSTRAINT salary_run_employees_id_company_id_key
      UNIQUE USING INDEX salary_run_employees_id_company_id_key;
  END IF;

  -- The run a payslip is on.
  ALTER TABLE public.salary_run_employees
    DROP CONSTRAINT salary_run_employees_salary_run_id_fkey;
  ALTER TABLE public.salary_run_employees
    ADD CONSTRAINT salary_run_employees_salary_run_id_fkey
    FOREIGN KEY (salary_run_id, company_id)
    REFERENCES public.salary_runs (id, company_id) ON DELETE CASCADE NOT VALID;

  -- The employee a row is about.
  ALTER TABLE public.salary_run_employees
    DROP CONSTRAINT salary_run_employees_employee_id_fkey;
  ALTER TABLE public.salary_run_employees
    ADD CONSTRAINT salary_run_employees_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.salary_absence_days
    DROP CONSTRAINT salary_absence_days_employee_id_fkey;
  ALTER TABLE public.salary_absence_days
    ADD CONSTRAINT salary_absence_days_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.salary_worked_days
    DROP CONSTRAINT salary_worked_days_employee_id_fkey;
  ALTER TABLE public.salary_worked_days
    ADD CONSTRAINT salary_worked_days_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.salary_payslip_deliveries
    DROP CONSTRAINT salary_payslip_deliveries_employee_id_fkey;
  ALTER TABLE public.salary_payslip_deliveries
    ADD CONSTRAINT salary_payslip_deliveries_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.salary_payslip_links
    DROP CONSTRAINT salary_payslip_links_employee_id_fkey;
  ALTER TABLE public.salary_payslip_links
    ADD CONSTRAINT salary_payslip_links_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.employee_benefits
    DROP CONSTRAINT employee_benefits_employee_id_fkey;
  ALTER TABLE public.employee_benefits
    ADD CONSTRAINT employee_benefits_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.employee_opening_balances
    DROP CONSTRAINT employee_opening_balances_employee_id_fkey;
  ALTER TABLE public.employee_opening_balances
    ADD CONSTRAINT employee_opening_balances_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.employee_vacation_balances
    DROP CONSTRAINT employee_vacation_balances_employee_id_fkey;
  ALTER TABLE public.employee_vacation_balances
    ADD CONSTRAINT employee_vacation_balances_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE CASCADE NOT VALID;

  -- Only the employee is cleared: the trip stays its company's.
  ALTER TABLE public.mileage_trips
    DROP CONSTRAINT mileage_trips_employee_id_fkey;
  ALTER TABLE public.mileage_trips
    ADD CONSTRAINT mileage_trips_employee_id_fkey
    FOREIGN KEY (employee_id, company_id)
    REFERENCES public.employees (id, company_id) ON DELETE SET NULL (employee_id) NOT VALID;

  -- The payslip a row is on.
  ALTER TABLE public.salary_line_items
    DROP CONSTRAINT salary_line_items_salary_run_employee_id_fkey;
  ALTER TABLE public.salary_line_items
    ADD CONSTRAINT salary_line_items_salary_run_employee_id_fkey
    FOREIGN KEY (salary_run_employee_id, company_id)
    REFERENCES public.salary_run_employees (id, company_id) ON DELETE CASCADE NOT VALID;

  -- Only the payslip is cleared: the registered day stays.
  ALTER TABLE public.salary_absence_days
    DROP CONSTRAINT salary_absence_days_salary_run_employee_id_fkey;
  ALTER TABLE public.salary_absence_days
    ADD CONSTRAINT salary_absence_days_salary_run_employee_id_fkey
    FOREIGN KEY (salary_run_employee_id, company_id)
    REFERENCES public.salary_run_employees (id, company_id)
    ON DELETE SET NULL (salary_run_employee_id) NOT VALID;

  ALTER TABLE public.salary_worked_days
    DROP CONSTRAINT salary_worked_days_salary_run_employee_id_fkey;
  ALTER TABLE public.salary_worked_days
    ADD CONSTRAINT salary_worked_days_salary_run_employee_id_fkey
    FOREIGN KEY (salary_run_employee_id, company_id)
    REFERENCES public.salary_run_employees (id, company_id)
    ON DELETE SET NULL (salary_run_employee_id) NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
