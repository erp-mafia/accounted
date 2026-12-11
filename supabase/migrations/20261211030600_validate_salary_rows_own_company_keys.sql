-- Validate the foreign keys added NOT VALID in 20261211030500.
-- Separate transaction: each scan runs under SHARE UPDATE EXCLUSIVE, not under
-- the ACCESS EXCLUSIVE lock of the preceding migration. VALIDATE CONSTRAINT
-- only reads the rows; nothing is rewritten.
-- pg-test: tests/pg/salary-rows-own-company.pg.test.ts

-- The tables are written on every calculation and registered day: fail the
-- migration job instead of queueing writes behind a long transaction.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_run_employees
    VALIDATE CONSTRAINT salary_run_employees_salary_run_id_fkey;
  ALTER TABLE public.salary_run_employees
    VALIDATE CONSTRAINT salary_run_employees_employee_id_fkey;
  ALTER TABLE public.salary_absence_days
    VALIDATE CONSTRAINT salary_absence_days_employee_id_fkey;
  ALTER TABLE public.salary_worked_days
    VALIDATE CONSTRAINT salary_worked_days_employee_id_fkey;
  ALTER TABLE public.salary_payslip_deliveries
    VALIDATE CONSTRAINT salary_payslip_deliveries_employee_id_fkey;
  ALTER TABLE public.salary_payslip_links
    VALIDATE CONSTRAINT salary_payslip_links_employee_id_fkey;
  ALTER TABLE public.employee_benefits
    VALIDATE CONSTRAINT employee_benefits_employee_id_fkey;
  ALTER TABLE public.employee_opening_balances
    VALIDATE CONSTRAINT employee_opening_balances_employee_id_fkey;
  ALTER TABLE public.employee_vacation_balances
    VALIDATE CONSTRAINT employee_vacation_balances_employee_id_fkey;
  ALTER TABLE public.mileage_trips
    VALIDATE CONSTRAINT mileage_trips_employee_id_fkey;
  ALTER TABLE public.salary_line_items
    VALIDATE CONSTRAINT salary_line_items_salary_run_employee_id_fkey;
  ALTER TABLE public.salary_absence_days
    VALIDATE CONSTRAINT salary_absence_days_salary_run_employee_id_fkey;
  ALTER TABLE public.salary_worked_days
    VALIDATE CONSTRAINT salary_worked_days_salary_run_employee_id_fkey;
END;
$$;
