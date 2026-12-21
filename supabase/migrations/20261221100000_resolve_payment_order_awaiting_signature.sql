-- resolve_payment_order: a payment left awaiting its signature can be let go
-- on the same terms as one the bank was given.
--
-- An order whose BankID finished but whose payment the bank never reported
-- on stays awaiting_signature. The bank answers "not found" to its cancel
-- (PAYMENT_CANCEL_NOT_FOUND_AT_BANK) and the status sync stops asking after
-- two weeks, so nothing could ever close it, and its invoice could never be
-- paid again. The person's word now settles it as it settles a submitted,
-- awaiting_second_signer or accepted one: only with a payment id the bank does
-- not find or no provider to ask. The rest of that rule (looked in the online
-- bank, two weeks past the payment day, the bank's last answer and the last
-- BankID start) is checked by its only caller, resolvePaymentOrder
-- (src/lib/payments/orders/lifecycle.ts), as before.
--
-- A signing the order is in may begin between that check and this call: it
-- moves the order to awaiting_signature, which the function used to refuse.
-- So the function now reads the order's signing itself and refuses
-- (signing_recent) when it was made or its BankID started within two weeks,
-- and (bank_answer_recent) when the locked order holds a bank answer from
-- within two weeks, both counted by the Stockholm day as the caller counts.
-- That holds for every status the branch takes, so it refuses more than
-- before, never less; the caller turns either into the day to name. The
-- signing is locked after the invoice and before the order, the order a
-- claim and a resign take them in, so a status sync moving it to a second
-- signer is seen. An order awaiting its signature in a signing that
-- awaits a second signer is not let go at all: a second signature may still
-- sign it with the rest of the basket.
--
-- Copied from the newest definition (20261010090000_payment_orders.sql, the
-- same body production runs); only the not_at_bank branch with a payment id
-- changes. Same signature, SECURITY DEFINER, search_path and grants.

CREATE OR REPLACE FUNCTION public.resolve_payment_order(
  p_company_id                  uuid,
  p_order_id                    uuid,
  p_resolution                  text,
  p_user_id                     uuid,
  p_bank_answer                 text DEFAULT NULL,
  p_supplier_invoice_payment_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role    text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_actor       uuid := p_user_id;
  v_caller_role text;
  v_order       public.payment_orders%ROWTYPE;
  v_payment     public.supplier_invoice_payments%ROWTYPE;
  v_answer      text;
  v_signing_at  timestamptz;
  v_signing_st  text;
  v_recent_at   timestamptz;
  v_today       date;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'unauthorized: payment orders are resolved through the server only' USING ERRCODE = '42501';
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
  IF p_resolution IS NULL OR p_resolution NOT IN ('not_at_bank', 'paid')
     OR (p_resolution = 'paid' AND p_supplier_invoice_payment_id IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'resolution not_at_bank, or paid with a payment row');
  END IF;

  -- The invoice before the order (the claim's lock order).
  PERFORM si.id
     FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id
      AND si.id = (SELECT po.supplier_invoice_id FROM public.payment_orders po
                    WHERE po.id = p_order_id AND po.company_id = p_company_id)
      FOR UPDATE;
  -- Then its signing, before the order, as a claim and a resign take them:
  -- a status sync moving the signing to a second signer finishes before the
  -- signing is read below.
  PERFORM b.id
     FROM public.payment_order_batches b
    WHERE b.company_id = p_company_id
      AND b.id = (SELECT po.batch_id FROM public.payment_orders po
                   WHERE po.id = p_order_id AND po.company_id = p_company_id)
      FOR UPDATE;
  SELECT * INTO v_order
    FROM public.payment_orders po
   WHERE po.id = p_order_id AND po.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'details', p_order_id);
  END IF;

  IF p_resolution = 'not_at_bank' THEN
    IF v_order.status = 'submitted' AND v_order.provider_payment_id IS NULL AND v_order.outcome_unknown_at IS NOT NULL THEN
      v_answer := 'outcome_unknown';
      UPDATE public.payment_orders
         SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor, outcome_unknown_at = NULL
       WHERE id = p_order_id;
    ELSIF v_order.provider_payment_id IS NOT NULL
          AND v_order.status IN ('submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted')
          AND p_bank_answer IN ('not_found', 'no_provider') THEN
      -- Its signing and the bank's last answer as they stand now, not as the
      -- caller read them: a signing made, a BankID started or a bank answer
      -- within two weeks (UNANSWERED_READ_STOP_DAYS) may still mean the
      -- payment is signed. Counted by the Stockholm day, as the caller counts,
      -- so this refuses only what came after the caller's count.
      -- The signing was locked above, before the order.
      SELECT greatest(b.created_at, coalesce(b.signing_started_at, b.created_at)), b.status
        INTO v_signing_at, v_signing_st
        FROM public.payment_order_batches b
       WHERE b.id = v_order.batch_id AND b.company_id = p_company_id;
      -- A payment awaiting its signature in a signing that awaits a second
      -- signer: the second signature, begun at any time, may sign it with
      -- the rest of the basket, so it waits for that signing to end.
      IF v_order.status = 'awaiting_signature' AND v_signing_st = 'awaiting_second_signer' THEN
        RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                                  'details', jsonb_build_object('status', v_order.status, 'signing_status', v_signing_st));
      END IF;
      v_today := (now() AT TIME ZONE 'Europe/Stockholm')::date;
      v_recent_at := greatest(v_signing_at, v_order.provider_status_at);
      IF (v_recent_at AT TIME ZONE 'Europe/Stockholm')::date > v_today - 15 THEN
        RETURN jsonb_build_object('ok', false,
                                  'code', CASE WHEN (v_signing_at AT TIME ZONE 'Europe/Stockholm')::date > v_today - 15
                                               THEN 'signing_recent' ELSE 'bank_answer_recent' END,
                                  'details', jsonb_build_object('status', v_order.status, 'at', v_recent_at));
      END IF;
      v_answer := p_bank_answer;
      UPDATE public.payment_orders
         SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor
       WHERE id = p_order_id;
    ELSE
      RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                                'details', jsonb_build_object('status', v_order.status,
                                                              'has_payment_id', v_order.provider_payment_id IS NOT NULL,
                                                              'outcome_unknown', v_order.outcome_unknown_at IS NOT NULL));
    END IF;
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
    VALUES
      (p_company_id, p_order_id, 'cancelled', v_order.status, 'cancelled', v_actor,
       jsonb_strip_nulls(jsonb_build_object('resolution', 'not_at_bank', 'by', 'person', 'bank_answer', v_answer,
                                            'provider_payment_id', v_order.provider_payment_id)));
    RETURN jsonb_build_object('ok', true, 'status', 'cancelled');
  END IF;

  -- 'paid'
  IF NOT ((v_order.status = 'submitted' AND (v_order.provider_payment_id IS NOT NULL OR v_order.outcome_unknown_at IS NOT NULL))
          OR v_order.status IN ('awaiting_second_signer', 'accepted')
          OR (v_order.status = 'executed' AND v_order.supplier_invoice_payment_id IS NULL)) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                              'details', jsonb_build_object('status', v_order.status,
                                                            'has_payment_id', v_order.provider_payment_id IS NOT NULL,
                                                            'outcome_unknown', v_order.outcome_unknown_at IS NOT NULL));
  END IF;
  SELECT * INTO v_payment
    FROM public.supplier_invoice_payments p
   WHERE p.id = p_supplier_invoice_payment_id AND p.company_id = p_company_id;
  IF NOT FOUND OR v_payment.supplier_invoice_id IS DISTINCT FROM v_order.supplier_invoice_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'payment_not_found', 'details', p_supplier_invoice_payment_id);
  END IF;
  IF abs(v_payment.amount - v_order.amount) > 0.01
     OR EXISTS (SELECT 1 FROM public.payment_orders po WHERE po.supplier_invoice_payment_id = v_payment.id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'payment_mismatch', 'details', p_supplier_invoice_payment_id);
  END IF;

  UPDATE public.payment_orders
     SET status = 'executed',
         executed_at = coalesce(executed_at, now()),
         outcome_unknown_at = NULL,
         supplier_invoice_payment_id = v_payment.id,
         matched_transaction_id = v_payment.transaction_id,
         matched_at = now()
   WHERE id = p_order_id;
  INSERT INTO public.payment_order_events
    (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
  VALUES
    (p_company_id, p_order_id, 'matched', v_order.status, 'executed', v_actor,
     jsonb_build_object('supplier_invoice_payment_id', v_payment.id, 'transaction_id', v_payment.transaction_id,
                        'by', 'person', 'resolution', 'paid'));
  RETURN jsonb_build_object('ok', true, 'status', 'executed');
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_payment_order(uuid, uuid, text, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_payment_order(uuid, uuid, text, uuid, text, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
