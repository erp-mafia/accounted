-- A salary run's avvikelseperiod may be empty: start the day after end.
--
-- After a switch from same_month to previous_month, the run of the month
-- before already read every day up to the end of its pay month, and the next
-- run's days belong to the run after it. That first run reads no deviations
-- (lib/salary/deviation-period.ts, startAfterPreviousRun): it pays the fixed
-- salary, and its window is stored as start = end + 1, which every date
-- filter (date >= start AND date <= end) matches nothing with.
--
-- Only exactly one day of inversion is allowed; any other inverted window is
-- still a typo. The 62-day cap is unchanged.

ALTER TABLE public.salary_runs
  DROP CONSTRAINT IF EXISTS salary_runs_deviation_period_check;

ALTER TABLE public.salary_runs
  ADD CONSTRAINT salary_runs_deviation_period_check
  CHECK (
    (deviation_period_start IS NULL AND deviation_period_end IS NULL)
    OR (
      deviation_period_start IS NOT NULL
      AND deviation_period_end IS NOT NULL
      AND deviation_period_start <= deviation_period_end + 1
      AND deviation_period_end - deviation_period_start <= 61
    )
  );

COMMENT ON COLUMN public.salary_runs.deviation_period_start IS
  'First day of the window the run reads absence and worked days from. NULL = first day of the pay month. The day after deviation_period_end = the run reads no deviations.';
