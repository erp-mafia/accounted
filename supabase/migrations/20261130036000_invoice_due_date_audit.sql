-- The history of a customer invoice's due date after it was issued.
--
-- What
--
-- A sent, unpaid customer invoice can now get a new due date (förfallodatum),
-- for example when the customer is given more time to pay
-- (POST /api/invoices/[id]/due-date, lib/invoices/due-date-change.ts). The
-- due date is not on the verifikat, so nothing is booked; what has to stay is
-- the trail: the old date, the new date, who moved it and when. This trigger
-- writes that trail to audit_log, the company's immutable log, in the same
-- transaction as the update, whichever door made it.
--
-- Why not write_audit_log()
--
-- write_audit_log() copies the whole row into old_state/new_state. An
-- invoices row holds the ROT/RUT personnummer (sealed, but still the
-- person's identifier), the delivery address, the payee's account details
-- and free-text notes, none of which belongs in a log that cannot be erased.
-- So this is a function of its own (like audit_employee_pay_basis,
-- 20261101003400) that keeps the due date, the status and the number.
--
-- WHO
--
-- Exactly as write_audit_log() (20261031202000): the person is the session's
-- user, else the person a service-role request acts for
-- (service_request_actor()), else the row's user_id; the credential is the
-- one an RPC set in gnubok.actor_type / gnubok.actor_label, else the
-- request's, else 'user'.
--
-- Scope
--
--   * AFTER UPDATE OF due_date, only when the date actually changed on an
--     issued faktura (status no longer 'draft', document_type 'invoice'). A
--     draft's date is edited freely and logs nothing; quotes, proformas and
--     delivery notes log nothing.
--   * The sandbox teardown flag skips the trigger, as in write_audit_log().
--   * Record only: the trigger returns NEW unchanged and raises nothing of
--     its own. invoices is not in the behandlingshistorik's audited tables:
--     the due date is not part of the bookkeeping. The invoice page reads
--     these rows as the due date's history.
--
-- Nothing here touches the migration 017 triggers, posted entries or their
-- lines.
--
-- pg-test: tests/pg/invoice-due-date-audit.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.audit_invoice_due_date()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id     uuid;
  v_session     uuid;
  v_actor_type  text;
  v_actor_label text;
  v_request     record;
BEGIN
  -- Same teardown guard as write_audit_log() (20260807130000).
  IF current_setting('gnubok.sandbox_cleanup', true) = 'true' THEN
    RETURN NEW;
  END IF;

  -- WHO, as in write_audit_log (20261031202000): the session's user, else the
  -- person a service-role request acts for, else the row's user_id; the
  -- credential the RPC was handed, else the request's, else 'user'.
  v_user_id := NEW.user_id;
  v_actor_type := nullif(current_setting('gnubok.actor_type', true), '');
  v_actor_label := nullif(current_setting('gnubok.actor_label', true), '');
  v_session := auth.uid();
  IF v_session IS NOT NULL THEN
    v_user_id := v_session;
  ELSE
    SELECT r.user_id, r.actor_type, r.actor_label INTO v_request
      FROM public.service_request_actor() r;
    v_user_id := COALESCE(v_request.user_id, v_user_id);
    IF v_actor_type IS NULL AND v_request.actor_type IS NOT NULL THEN
      v_actor_type := v_request.actor_type;
      v_actor_label := v_request.actor_label;
    END IF;
  END IF;

  INSERT INTO public.audit_log (
    user_id, company_id, action, table_name, record_id, actor_id,
    old_state, new_state, description, actor_type, actor_label
  )
  VALUES (
    v_user_id, NEW.company_id, 'UPDATE', TG_TABLE_NAME, NEW.id, v_user_id,
    jsonb_build_object('due_date', OLD.due_date, 'status', OLD.status, 'invoice_number', OLD.invoice_number),
    jsonb_build_object('due_date', NEW.due_date, 'status', NEW.status, 'invoice_number', NEW.invoice_number),
    'Changed due date of invoice ' || COALESCE(NEW.invoice_number, NEW.id::text),
    COALESCE(v_actor_type, 'user'),
    v_actor_label
  );

  RETURN NEW;
END;
$function$;

COMMENT ON FUNCTION public.audit_invoice_due_date() IS
  'The due date history of an issued customer invoice: writes the old and new due date, the status and the number to audit_log when the date changes after issue. Never the rest of the row. Actor as write_audit_log().';

REVOKE EXECUTE ON FUNCTION public.audit_invoice_due_date() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS audit_invoices_due_date ON public.invoices;
CREATE TRIGGER audit_invoices_due_date
  AFTER UPDATE OF due_date ON public.invoices
  FOR EACH ROW
  WHEN (OLD.due_date IS DISTINCT FROM NEW.due_date
        AND OLD.status <> 'draft'
        AND COALESCE(NEW.document_type, 'invoice') = 'invoice')
  EXECUTE FUNCTION public.audit_invoice_due_date();

COMMENT ON TRIGGER audit_invoices_due_date ON public.invoices IS
  'The due date history of an issued faktura (lib/invoices/due-date-change.ts): fires only when due_date changes after the invoice left draft.';
