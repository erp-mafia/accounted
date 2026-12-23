-- A recurring invoice schedule can run as rarely as every other year.
--
-- interval_months was capped at 12 when the column was added
-- (20260806090000), so something billed every second year could not be a
-- schedule at all. The cap is now 24. The cron advances next_run_date and
-- period_start by whole months whatever the number is, so nothing else in the
-- database changes. The same cap in code is MAX_INTERVAL_MONTHS
-- (src/lib/invoices/recurring-run-date.ts).
--
-- Every stored row is 1-12 and passes the wider check, so it is validated
-- here: the table holds one row per schedule and the scan is short.

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER TABLE public.recurring_invoice_schedules
    DROP CONSTRAINT IF EXISTS recurring_invoice_schedules_interval_months_check;
  ALTER TABLE public.recurring_invoice_schedules
    ADD CONSTRAINT recurring_invoice_schedules_interval_months_check
    CHECK (interval_months BETWEEN 1 AND 24);
END;
$$;

NOTIFY pgrst, 'reload schema';
