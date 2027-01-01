-- pg-test: tests/pg/payment-orders-salary.pg.test.ts
--
-- A draft payroll run can be deleted when every bank payment made for it was
-- cancelled before it reached the bank.
--
-- A run that is taken back to draft has its prepared payments cancelled
-- (salary_run_recall_guard_bank_payments, 20261027100000), but they still
-- name the run, and fk_payment_orders_salary_run refused its delete for good:
-- a run made by mistake stayed once somebody had opened its payment.
--
-- An order that never left the app may be deleted: it was never claimed for a
-- bank, has no payment id and is in no signing (guard_payment_order_delete,
-- 20261010090000, by which a supplier invoice goes with its drafts). The
-- run's cancelled orders of that kind now go before the run does. Every other
-- order stays: one that was signed, sent, rejected or failed, whose outcome
-- is unknown or that the bank does not find. Each of those was claimed for a
-- bank (submitted_at is never cleared), so the key refuses the run's delete
-- as before, and the whole statement with it: no order goes on its own.
--
-- Who deleted what stays in the audit log. Each order has its rows there from
-- the day it was prepared (audit_payment_orders), and the run gets one when
-- it is deleted: until now a deleted run left none. Its payments' rows name
-- it only by id.

-- CREATE TRIGGER takes a short lock on salary_runs: fail rather than queue.
SELECT set_config('lock_timeout', '5s', true);

CREATE FUNCTION public.salary_run_deletes_unsent_payments()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  DELETE FROM public.payment_orders po
   WHERE po.salary_run_id = OLD.id
     AND po.company_id = OLD.company_id
     AND po.status = 'cancelled'
     AND po.submitted_at IS NULL
     AND po.provider_payment_id IS NULL
     AND po.batch_id IS NULL;
  RETURN OLD;
END;
$function$;

-- SECURITY DEFINER: the person deleting the run may not write payment_orders,
-- which only the server writes. Nothing calls it directly.
REVOKE ALL ON FUNCTION public.salary_run_deletes_unsent_payments() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER salary_run_deletes_unsent_payments
  BEFORE DELETE ON public.salary_runs
  FOR EACH ROW WHEN (OLD.status = 'draft')
  EXECUTE FUNCTION public.salary_run_deletes_unsent_payments();

CREATE TRIGGER audit_salary_runs_delete
  AFTER DELETE ON public.salary_runs
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

NOTIFY pgrst, 'reload schema';
