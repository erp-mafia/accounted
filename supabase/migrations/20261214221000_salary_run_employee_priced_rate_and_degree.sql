-- The hourly rate and employment degree a payslip was priced on, kept on the
-- payslip, so a correction prices the month that was paid and not the
-- employee as they are today.
--
-- The salary run calculation (src/lib/salary/run-calculation.ts) reads the
-- employee's hourly_rate and employment_degree. salary_run_employees kept no
-- hourly rate, and its employment_degree is the degree when the employee
-- joined the run, which the calculation never rewrites. A correction
-- (src/lib/salary/correct-run.ts) copies the paid payslips and replaced the
-- month's declaration with figures priced on the employee's rate and degree
-- of the day it was calculated.
--
--   - priced_hourly_rate and priced_employment_degree are written by the
--     calculation of an ordinary run, with the rest of the row it saves:
--     what it priced. A correction's own calculation never writes them.
--   - A correction run copies them with the row, and prices from them
--     (src/lib/salary/line-item-roles.ts pricedRateAndDegree).
--   - NULL on a payslip calculated before this column existed, on a
--     correction of one, and on an employee added to a correction: a priced
--     degree is never NULL (every employee has one), so a NULL degree says
--     nothing was saved, and such a payslip is priced on the employee's
--     today with a warning that says so. priced_hourly_rate is NULL also when
--     the employee had no hourly rate.
--
-- salary_run_employees policies and grants cover the new columns as they
-- cover the table.

SET lock_timeout = '5s';

ALTER TABLE public.salary_run_employees
  ADD COLUMN IF NOT EXISTS priced_hourly_rate numeric,
  ADD COLUMN IF NOT EXISTS priced_employment_degree numeric;

COMMENT ON COLUMN public.salary_run_employees.priced_hourly_rate IS
  'The hourly rate the salary run calculation priced this payslip on, saved by the calculation of an ordinary run; a correction run copies it and prices from it. NULL when the employee had no hourly rate, and when priced_employment_degree is NULL.';

COMMENT ON COLUMN public.salary_run_employees.priced_employment_degree IS
  'The employment degree the salary run calculation priced this payslip on, saved by the calculation of an ordinary run; a correction run copies it and prices from it. NULL when nothing was saved: a payslip calculated before this column existed, a correction of one, or an employee added to a correction.';

NOTIFY pgrst, 'reload schema';
