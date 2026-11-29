-- The vacation balance printed on a payslip, frozen on its run row.
--
-- The lönespecifikation prints the employee's semestersaldo: paid days left,
-- sparade dagar and obetalda dagar, each only where it applies. The figures
-- come from the vacation ledger derivation (src/lib/salary/vacation-ledger.ts)
-- with the run itself counted, written when the run is approved (the first
-- status from which payslips go out) and refreshed when it is booked, the
-- same two moments the "Ackumulerat" snapshot (ytd_*) is refreshed. A payslip
-- printed again later shows the balance as it stood at that run, not today's.
--
-- Written by src/lib/salary/payslips/vacation-balance-snapshot.ts. NULL on
-- rows of runs approved before this column existed, on draft and review
-- rows, and for an employee without paid vacation days (vacation_rule none or
-- semesterersattning): the payslip then prints no balance.
--
-- The table's existing grants and RLS policies cover the new column.

ALTER TABLE public.salary_run_employees
  ADD COLUMN vacation_balance jsonb;

COMMENT ON COLUMN public.salary_run_employees.vacation_balance IS
  'Semestersaldo printed on this payslip, frozen at approval and refreshed at booking: {vacation_year_start, paid_days, paid_days_off, saved_days, unpaid_days} in days. NULL: no balance printed (not approved yet, approved before 2026-11-30, or no paid vacation days).';

NOTIFY pgrst, 'reload schema';
