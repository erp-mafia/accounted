-- Recurring invoice schedules: lines for the next invoice only.
--
-- A schedule's lines are a template, copied onto every invoice it creates. A
-- deposit or a one-time fee belongs on one invoice: until now the schedule's
-- automatic sending had to be switched off and the draft edited by hand.
--
-- one_off marks such a line. The run that creates the schedule's next invoice
-- (lib/invoices/recurring-schedule-service.ts) copies it after the template
-- and names that invoice in one_off_invoice_id, so no later run bills it
-- again. ON DELETE SET NULL is the rule, not a fallback: a draft deleted
-- before it was issued billed nothing, and its one-off lines wait for the
-- next invoice again. A numbered draft is makulerad, not deleted, so a trigger
-- does the same there, in the transaction that cancels it (as
-- release_webshop_order_on_invoice_cancel, 20260916200000): a second statement
-- from the application could fail and leave the lines billed by nothing.
--
-- Additive only: every existing row reads one_off = false, a template line.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.recurring_invoice_schedule_items
  ADD COLUMN one_off boolean NOT NULL DEFAULT false,
  ADD COLUMN one_off_invoice_id uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  ADD CONSTRAINT recurring_invoice_schedule_items_billed_is_one_off
    CHECK (one_off OR one_off_invoice_id IS NULL);

-- ON DELETE SET NULL and the trigger below look up the lines of an invoice.
CREATE INDEX idx_risi_one_off_invoice_id
  ON public.recurring_invoice_schedule_items (one_off_invoice_id)
  WHERE one_off_invoice_id IS NOT NULL;

CREATE FUNCTION public.release_one_off_lines_on_invoice_cancel()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.recurring_invoice_schedule_items
     SET one_off_invoice_id = NULL
   WHERE one_off_invoice_id = NEW.id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER release_one_off_lines_on_invoice_cancel
  AFTER UPDATE OF status ON public.invoices
  FOR EACH ROW
  WHEN (NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled')
  EXECUTE FUNCTION public.release_one_off_lines_on_invoice_cancel();

COMMENT ON COLUMN public.recurring_invoice_schedule_items.one_off IS
  'true = a line for the schedule''s next invoice only; false = a template line, copied onto every invoice.';
COMMENT ON COLUMN public.recurring_invoice_schedule_items.one_off_invoice_id IS
  'The invoice that billed a one-off line. NULL = it waits for the next invoice, again when the draft that had it was removed.';

NOTIFY pgrst, 'reload schema';
