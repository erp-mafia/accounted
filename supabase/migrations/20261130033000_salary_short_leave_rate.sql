-- The payroll calculation policy gains short_leave_rate.
--
-- How a day of VAB, tjänstledighet utan lön or föräldraledighet is deducted
-- while it is priced per working day (every VAB day; the other two under
-- long_leave = workdays, or in an episode of at most five working days under
-- calendar_after_five_workdays):
--   - daily_divisor (default, the historical engine): månadslön / dagdivisor
--     per day, weighted by the row's hours;
--   - annual_hourly: per absent hour at månadslön × 12 / (52 ×
--     veckoarbetstid), the timlön sick_rate = annual_hourly already uses.
-- An absent key reads the default (SalaryCalculationPolicySchema in
-- src/lib/salary/calculation-policy.ts), so no stored policy changes and
-- every existing company calculates as before.
--
-- pg-test: covered-by tests/pg/salary-short-leave-rate.pg.test.ts

ALTER TABLE public.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_salary_calculation_policy_check;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_salary_calculation_policy_check
  CHECK (
    jsonb_typeof(salary_calculation_policy) = 'object'
    AND salary_calculation_policy - ARRAY[
      'partial_month', 'sick_rate', 'short_leave_rate', 'long_leave', 'leave_context', 'net_rounding',
      'one_off_tax_rounding', 'vacation_day_value'
    ] = '{}'::jsonb
    AND coalesce(salary_calculation_policy ->> 'partial_month' IN ('workdays', 'annual_calendar_days'), true)
    AND coalesce(salary_calculation_policy ->> 'sick_rate' IN ('daily_divisor', 'annual_hourly'), true)
    AND coalesce(salary_calculation_policy ->> 'short_leave_rate' IN ('daily_divisor', 'annual_hourly'), true)
    AND coalesce(salary_calculation_policy ->> 'long_leave' IN ('workdays', 'calendar_after_five_workdays'), true)
    AND coalesce(salary_calculation_policy ->> 'leave_context' IN ('all_registered', 'through_deviation_end'), true)
    AND coalesce(salary_calculation_policy ->> 'net_rounding' IN ('up', 'nearest'), true)
    AND coalesce(salary_calculation_policy ->> 'one_off_tax_rounding' IN ('truncate', 'nearest'), true)
    AND coalesce(salary_calculation_policy ->> 'vacation_day_value' IN ('daily_divisor', 'percent_4_6'), true)
  );

COMMENT ON COLUMN public.company_settings.salary_calculation_policy IS
  'Payroll calculation conventions (beräkningsprinciper): partial_month, sick_rate, short_leave_rate, long_leave, leave_context, net_rounding, one_off_tax_rounding, vacation_day_value. {} = every default = the historical engine. Validated by SalaryCalculationPolicySchema and snapshotted into salary_runs.calculation_params at calculate.';

NOTIFY pgrst, 'reload schema';
