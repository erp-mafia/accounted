-- Taking an approved salary run back cancels its draft salary payments, and
-- the guard names who did it: payment_orders.cancelled_by and the
-- 'cancelled' events' actor_user_id. It read auth.uid() alone, which names
-- nobody on a service-role request. A person's approval in the app commits
-- through the service role pinned to the company
-- (lib/pending-operations/approval-client.ts), as the MCP, v1 and BankID
-- link doors do, so a recall approved there cancelled the drafts with no
-- one named.
--
-- The person a service-role request acts for is named in its actor header
-- (lib/supabase/actor-header.ts), read by public.service_request_actor()
-- (20261031202000), as the audit triggers read it. A session's own user
-- still comes first; a request that names nobody stays NULL, as before.
--
-- The body is 20261027100000's, the only definition, with the actor line
-- changed. The trigger itself is unchanged.

CREATE OR REPLACE FUNCTION public.salary_run_recall_guard_bank_payments()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_live  int;
  v_ids   uuid[];
  v_actor uuid := COALESCE(auth.uid(), (SELECT r.user_id FROM public.service_request_actor() r));
BEGIN
  IF NEW.status NOT IN ('draft', 'review') OR OLD.status IN ('draft', 'review') THEN
    RETURN NEW;
  END IF;

  SELECT count(*) INTO v_live
    FROM public.payment_orders po
   WHERE po.company_id = OLD.company_id
     AND po.salary_run_id = OLD.id
     AND po.purpose = 'salary'
     AND po.status IN ('approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed');
  IF v_live > 0 THEN
    RAISE EXCEPTION 'salary run % has % bank payment(s) approved, at the bank or executed', OLD.id, v_live
      USING ERRCODE = 'check_violation',
            HINT = 'salary_run_in_bank_payment';
  END IF;

  WITH cancelled AS (
    UPDATE public.payment_orders po
       SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor
     WHERE po.company_id = OLD.company_id
       AND po.salary_run_id = OLD.id
       AND po.purpose = 'salary'
       AND po.status = 'draft'
    RETURNING po.id
  )
  SELECT array_agg(id) INTO v_ids FROM cancelled;
  IF v_ids IS NOT NULL THEN
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
    SELECT OLD.company_id, id, 'cancelled', 'draft', 'cancelled', v_actor,
           jsonb_build_object('reason', 'salary_run_recalled')
      FROM unnest(v_ids) AS id;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.salary_run_recall_guard_bank_payments() FROM PUBLIC, anon, authenticated;
