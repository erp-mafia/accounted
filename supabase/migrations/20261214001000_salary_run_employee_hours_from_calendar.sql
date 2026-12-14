-- Where a payslip's hours_worked came from: the sum of the worked days that
-- the salary run calculation stored there, or a total someone entered.
--
-- hours_worked holds both (src/lib/salary/run-calculation.ts, step 8g). Only
-- an entered total is pay of its own: a stored sum whose worked days have all
-- left the run's window (deleted, moved to another date or carried to another
-- run) is not paid again (src/lib/salary/entered-hours-warnings.ts). The run's
-- record of the sums it stored (calculation_params.hours_worked_from_calendar)
-- cannot tell that sum from the same figure typed in afterwards, and is
-- written after the payslips, so the answer is kept on the row, in the same
-- write as hours_worked:
--   - by the calculation: true for the calendar's sum, false for a total that
--     was entered or given and for a sum it cleared, else unchanged;
--   - by the per-run hours write (src/lib/salary/run-employees.ts): false.
-- A correction run copies it with the row (src/lib/salary/correct-run.ts).
-- NULL on rows written before this column existed: the run's record answers
-- for them.
--
-- salary_run_employees policies and grants cover the new column as they
-- cover the table.

SET lock_timeout = '5s';

ALTER TABLE public.salary_run_employees
  ADD COLUMN IF NOT EXISTS hours_worked_from_calendar boolean;

COMMENT ON COLUMN public.salary_run_employees.hours_worked_from_calendar IS
  'True when hours_worked is the sum of the worked days the salary run calculation stored, false when it is a total that was entered or given (or a sum the calculation cleared). NULL on rows written before 2026-12-14, for which the run''s calculation_params.hours_worked_from_calendar answers.';

NOTIFY pgrst, 'reload schema';
