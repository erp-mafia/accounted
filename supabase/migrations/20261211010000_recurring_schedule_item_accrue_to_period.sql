-- Recurring invoice schedule lines: periodisera to the period the invoice covers.
--
-- A schedule already knows the billing period of its next invoice
-- (period_start and interval_months), and an invoice line already carries a
-- periodisering (invoice_items.accrual_period_start, accrual_period_end,
-- accrual_balance_account) that is posted when the invoice is issued.
-- accrue_to_period joins the two: every invoice the schedule creates gets
-- the period it covers on that line (lib/invoices/recurring-accrual.ts), so
-- rent invoiced in advance is revenue of the month it is for without anyone
-- editing each invoice.
--
-- Additive only: one boolean with a constant default (metadata-only, no
-- table rewrite); every existing line reads false and bills as before. The
-- app sends the column only for a save that asks for periodisering, so other
-- saves work in the minutes between deploy and this migration.
--
-- pg-test: skip (plain boolean column, no trigger/RPC/RLS/DEFERRABLE change; the rule is TS-side, covered by recurring-schedule-service unit tests)

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.recurring_invoice_schedule_items
  ADD COLUMN IF NOT EXISTS accrue_to_period boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.recurring_invoice_schedule_items.accrue_to_period IS
  'true = every invoice the schedule creates periodiserar this line to the billing period it covers (the schedule''s period_start and interval_months).';

NOTIFY pgrst, 'reload schema';
