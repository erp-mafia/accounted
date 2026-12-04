-- Recurring invoice schedules: an optional end date.
-- pg-test: tests/pg/recurring-schedule-end-date.pg.test.ts
--
-- end_date is the last day a run may create an invoice (inclusive). Every
-- door compares a run date with it through one rule (runDateAfterEnd in
-- lib/invoices/recurring-run-date.ts): the run that bills the last date on or
-- before it pauses the schedule in the same write that moves next_run_date
-- past it, and the hourly run pauses a schedule whose run date lies after it
-- without creating anything. The save doors refuse an end date before the
-- first run, and one before the next run of an active schedule. NULL = no
-- end: the schedule runs until it is paused or deleted, as before. The column
-- is new and NULL on every existing row, so nothing changes for them.

ALTER TABLE public.recurring_invoice_schedules
  ADD COLUMN IF NOT EXISTS end_date date;

COMMENT ON COLUMN public.recurring_invoice_schedules.end_date IS
  'Last day a run may create an invoice (inclusive). The run that bills the last date on or before it pauses the schedule; a run dated after it creates nothing and pauses the schedule. NULL = no end.';

NOTIFY pgrst, 'reload schema';
