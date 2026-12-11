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

-- An edit of the one-off lines: the waiting ones swapped for p_lines (an array
-- of lines as toRecurringScheduleItemRow writes them), the template's for
-- p_template (NULL keeps them), and the schedule's own fields in p_fields
-- saved, in one transaction, so no run reads the new lines beside the customer,
-- the period or the status they were not meant for.
--
-- Only when the schedule is as the edit read it, or it answers false and
-- writes nothing:
-- - p_last_run_at is still its last_run_at, which a run moves when it claims
--   the schedule and again when it records its invoice: the lines may have
--   been meant for that invoice, which is without them;
-- - p_waiting and p_billed still name its one-off lines, waiting and billed:
--   an invoice that took one since, or another edit that changed them, would
--   have a line billed twice.
-- The schedule's lock makes two edits, and an edit and a run's claim or record,
-- take turns. The lines' locks make an edit and the run that bills them
-- (takeOneOffLines) do so: the run either has a line before the edit reads it,
-- or finds it gone and tries again.
--
-- Runs with the caller's rights, so row level security holds as for the tables.
CREATE FUNCTION public.replace_recurring_one_off_lines(
  p_company_id uuid,
  p_schedule_id uuid,
  p_last_run_at timestamptz,
  p_waiting uuid[],
  p_billed uuid[],
  p_lines jsonb,
  p_template jsonb,
  p_fields jsonb
) RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_last_run_at timestamptz;
  v_unchanged boolean;
  v_set text;
BEGIN
  SELECT last_run_at INTO v_last_run_at FROM public.recurring_invoice_schedules
    WHERE id = p_schedule_id AND company_id = p_company_id
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recurring schedule not found for this company' USING ERRCODE = 'P0002';
  END IF;
  IF v_last_run_at IS DISTINCT FROM p_last_run_at THEN
    RETURN false;
  END IF;

  PERFORM 1 FROM public.recurring_invoice_schedule_items
    WHERE schedule_id = p_schedule_id AND one_off
    ORDER BY id
    FOR UPDATE;

  -- A statement of its own, so it reads what was committed while the locks
  -- were waited for.
  SELECT coalesce(array_agg(id ORDER BY id) FILTER (WHERE one_off_invoice_id IS NULL), '{}')
           = ARRAY(SELECT unnest(p_waiting) ORDER BY 1)
     AND coalesce(array_agg(id ORDER BY id) FILTER (WHERE one_off_invoice_id IS NOT NULL), '{}')
           = ARRAY(SELECT unnest(p_billed) ORDER BY 1)
    INTO v_unchanged
    FROM public.recurring_invoice_schedule_items
   WHERE schedule_id = p_schedule_id AND one_off;
  IF NOT v_unchanged THEN
    RETURN false;
  END IF;

  DELETE FROM public.recurring_invoice_schedule_items
    WHERE schedule_id = p_schedule_id
      AND CASE WHEN one_off THEN one_off_invoice_id IS NULL ELSE p_template IS NOT NULL END;

  -- Every column by the table's own row type: one the app writes on a line
  -- and this function does not know of is never dropped. No column default
  -- applies, so one added later as NOT NULL must be sent by the app.
  INSERT INTO public.recurring_invoice_schedule_items
  SELECT line.*
    FROM (
           SELECT value, true AS one_off FROM jsonb_array_elements(p_lines)
           UNION ALL
           SELECT value, false FROM jsonb_array_elements(p_template)
         ) AS given,
         LATERAL jsonb_populate_record(
           NULL::public.recurring_invoice_schedule_items,
           given.value || jsonb_build_object(
             'id', gen_random_uuid(),
             'created_at', now(),
             'schedule_id', p_schedule_id,
             'one_off', given.one_off,
             'one_off_invoice_id', NULL
           )
         ) AS line;

  SELECT string_agg(format('%1$I = given.%1$I', field), ', ') INTO v_set
    FROM jsonb_object_keys(p_fields) AS field;
  IF v_set IS NOT NULL THEN
    EXECUTE 'UPDATE public.recurring_invoice_schedules AS schedule SET ' || v_set
      || ' FROM jsonb_populate_record(NULL::public.recurring_invoice_schedules, $1) AS given WHERE schedule.id = $2'
      USING p_fields, p_schedule_id;
  END IF;

  RETURN true;
END;
$$;

COMMENT ON COLUMN public.recurring_invoice_schedule_items.one_off IS
  'true = a line for the schedule''s next invoice only; false = a template line, copied onto every invoice.';
COMMENT ON COLUMN public.recurring_invoice_schedule_items.one_off_invoice_id IS
  'The invoice that billed a one-off line. NULL = it waits for the next invoice, again when the draft that had it was removed.';

NOTIFY pgrst, 'reload schema';
