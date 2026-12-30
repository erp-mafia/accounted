-- pg-test: tests/pg/payment-orders.pg.test.ts
--
-- Payments that move to a new signing are signed the way they were made for,
-- by the person they were made for.
--
-- A bank that signs both with a BankID in our screen and on its own page fixes
-- the way when a payment is created there, and refuses the other from then on.
-- The way is kept on the signing (payment_order_batches.signing_method). When
-- one payment of a signing drops out, rebatch_payment_orders_for_signing moves
-- the rest to a new signing, which said nothing of the way until the caller
-- wrote it there. A caller that never got the answer, or died before that
-- write, left payments made for the bank's own page in a signing that asks for
-- a BankID, which the bank refuses every time.
--
-- The same went for the number and the IP address the payments were made with
-- (payment_batch_psus), which the bank wants on every later call to them. The
-- next press then named whoever was logged in, and the status sync, which has
-- no address of its own to send, could not read that the bank had them signed.
--
-- The new signing now takes both from the one it comes from, in the same
-- transaction. Body copied from the only definition, 20261010090000, with two
-- changes: signing_method in the INSERT, and the row of payment_batch_psus.
-- Same signature, search_path, SECURITY DEFINER and grants. No data changes.
CREATE OR REPLACE FUNCTION public.rebatch_payment_orders_for_signing(
  p_company_id uuid,
  p_batch_id   uuid,
  p_user_id    uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role    text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_actor       uuid := COALESCE(p_user_id, auth.uid());
  v_caller_role text;
  v_old         public.payment_order_batches%ROWTYPE;
  v_ids         uuid[];
  v_all         integer;
  v_details     jsonb;
  v_count       integer;
  v_total       numeric;
  v_currency    text;
  v_batch       public.payment_order_batches%ROWTYPE;
  v_orders      jsonb;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF NOT public.caller_is_company_member(p_company_id) THEN
      RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
        USING ERRCODE = '42501';
    END IF;
    v_actor := auth.uid();
  END IF;
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'unauthorized: no actor' USING ERRCODE = '42501';
  END IF;
  SELECT cm.role INTO v_caller_role
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id AND cm.user_id = v_actor;
  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'unauthorized: caller has no write role in company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  -- Invoices, then the signing, then its orders (the claim's lock order).
  PERFORM si.id
     FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id
      AND si.id IN (SELECT po.supplier_invoice_id FROM public.payment_orders po
                     WHERE po.company_id = p_company_id AND po.batch_id = p_batch_id)
    ORDER BY si.id
    FOR UPDATE;
  SELECT * INTO v_old
    FROM public.payment_order_batches b
   WHERE b.id = p_batch_id AND b.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'details', p_batch_id);
  END IF;
  IF v_old.status NOT IN ('created', 'failed') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_active', 'details', v_old.status);
  END IF;
  PERFORM po.id
     FROM public.payment_orders po
    WHERE po.company_id = p_company_id AND po.batch_id = p_batch_id
    ORDER BY po.id
    FOR UPDATE;

  -- A claimed order with neither a payment id nor an unknown outcome: its
  -- create is in flight, or never started. Signing now could leave it behind
  -- in a signing that moves on without it.
  SELECT jsonb_agg(po.id ORDER BY po.id) INTO v_details
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id
     AND po.batch_id = p_batch_id
     AND po.status = 'submitted'
     AND po.provider_payment_id IS NULL
     AND po.outcome_unknown_at IS NULL;
  IF v_details IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_in_progress', 'details', v_details);
  END IF;

  SELECT array_agg(po.id ORDER BY po.id) INTO v_ids
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id
     AND po.batch_id = p_batch_id
     AND po.status = 'submitted'
     AND po.provider_payment_id IS NOT NULL
     AND po.outcome_unknown_at IS NULL;
  IF v_ids IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'nothing_to_sign', 'details', p_batch_id);
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
           'id', po.id,
           'supplier_invoice_id', po.supplier_invoice_id,
           'reason', CASE WHEN si.is_credit_note THEN 'credit_note'
                          WHEN si.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue') THEN 'not_payable'
                          ELSE 'amount_exceeds_remaining' END))
    INTO v_details
    FROM public.payment_orders po
    JOIN public.supplier_invoices si ON si.id = po.supplier_invoice_id AND si.company_id = po.company_id
   WHERE po.company_id = p_company_id
     AND po.id = ANY(v_ids)
     AND (si.is_credit_note
          OR si.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue')
          OR po.amount > si.remaining_amount + 0.005);
  IF v_details IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ineligible', 'details', v_details);
  END IF;

  -- Nothing dropped out and the bank has the signing target: the same signing.
  SELECT count(*) INTO v_all
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.batch_id = p_batch_id;
  IF v_old.status = 'created'
     AND array_length(v_ids, 1) = v_old.order_count
     AND v_all = v_old.order_count
     AND (v_old.signing_target = 'payment' OR v_old.provider_batch_id IS NOT NULL) THEN
    SELECT jsonb_agg(to_jsonb(po) ORDER BY po.id) INTO v_orders
      FROM public.payment_orders po
     WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);
    RETURN jsonb_build_object('ok', true, 'same', true, 'batch', to_jsonb(v_old), 'orders', v_orders);
  END IF;

  SELECT count(*), round(sum(po.amount), 2), min(po.currency)
    INTO v_count, v_total, v_currency
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);

  INSERT INTO public.payment_order_batches
    (company_id, user_id, provider, signing_target, status, order_count, total_amount, currency, signing_method)
  VALUES
    (p_company_id, v_actor, v_old.provider, CASE WHEN v_count > 1 THEN 'basket' ELSE 'payment' END,
     'created', v_count, v_total, v_currency, v_old.signing_method)
  RETURNING * INTO v_batch;

  INSERT INTO public.payment_batch_psus (batch_id, company_id, psu_id_enc, psu_ip_address)
  SELECT v_batch.id, p.company_id, p.psu_id_enc, p.psu_ip_address
    FROM public.payment_batch_psus p
   WHERE p.batch_id = v_old.id;

  UPDATE public.payment_orders po
     SET batch_id = v_batch.id
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);

  IF v_old.status = 'created' THEN
    UPDATE public.payment_order_batches SET status = 'cancelled' WHERE id = v_old.id;
  END IF;

  INSERT INTO public.payment_order_events (company_id, payment_order_id, batch_id, event_type, actor_user_id, detail)
  SELECT p_company_id, x, v_batch.id, 'rebatched', v_actor, jsonb_build_object('from_batch_id', v_old.id)
    FROM unnest(v_ids) AS x;

  SELECT jsonb_agg(to_jsonb(po) ORDER BY po.id) INTO v_orders
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);

  RETURN jsonb_build_object('ok', true, 'same', false, 'batch', to_jsonb(v_batch), 'orders', v_orders);
END;
$function$;

REVOKE ALL ON FUNCTION public.rebatch_payment_orders_for_signing(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rebatch_payment_orders_for_signing(uuid, uuid, uuid) TO service_role;
