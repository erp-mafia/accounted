-- pg-test: tests/pg/payment-orders.pg.test.ts
--
-- A signed bank payment ends only on the bank's answer.
--
-- enforce_payment_order_lifecycle() let any service role write end such an
-- order, whatever the bank had said about it. A bank can answer that it has
-- only received a payment (RCVD), and "not found" to its cancel, after the
-- BankID has finished, and still carry the payment out on its date. An order
-- ended meanwhile no longer covers its invoice or salary (the one open order
-- indexes and create_*_payment_orders count live orders), so it is paid once
-- more, and both leave the account. The app asks the bank before it ends an
-- order; nothing in the database did.
--
-- An order whose payment at the bank is signed now becomes cancelled, rejected
-- or failed only
--   - with the bank's answer on it: provider_status CANC or RJCT, the codes of
--     the one provider there is (one with other codes needs a new version of
--     this function first). The status sync, the signing poll and a cancel the
--     bank confirmed write it in the statement that ends the order
--     (applyProviderState and cancelPaymentOrder, src/lib/payments/orders/);
--   - or by resolve_payment_order, not_at_bank: a person has looked in the
--     online bank, the bank does not find the payment or cannot be asked, and
--     two weeks have passed since the signing and the bank's last answer. The
--     function recorded that after its update; it now records it before, so
--     the trigger reads the event as the evidence it is.
-- Signed is what its signing says (signed_at, or signed or awaiting a second
-- signer), what the order says (accepted or awaiting a second signer), or what
-- any payment of the signing says (signed_at). One BankID signs them all, its
-- outcome may never reach us (its signing then stays created or failed), and
-- a bank may confirm one payment minutes before the rest. An order with none
-- of these, and one the bank holds no payment for, end as before.
--
-- Both bodies are copied from their newest definitions, the ones production
-- runs: 20261010090000_payment_orders.sql (the trigger function, plus this one
-- check) and 20261221120000_resolve_payment_order_awaiting_signature.sql (its
-- two updates of a not_at_bank order become one, after the event). Same
-- signatures, search_path, SECURITY DEFINER and grants. No data changes.

CREATE OR REPLACE FUNCTION public.enforce_payment_order_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_allowed text[];
BEGIN
  -- Identity never changes.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.supplier_invoice_id IS DISTINCT FROM OLD.supplier_invoice_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'payment_orders: identity columns are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Except the end-to-end id of an order claimed again: a new payment gets a
  -- new id, once a 'submitted' event keeps the old one for settlement.
  IF NEW.end_to_end_id IS DISTINCT FROM OLD.end_to_end_id
     AND NOT (OLD.status = 'approved' AND NEW.status = 'submitted' AND OLD.submitted_at IS NOT NULL
              AND EXISTS (SELECT 1 FROM public.payment_order_events e
                           WHERE e.payment_order_id = OLD.id
                             AND e.company_id = OLD.company_id
                             AND e.event_type = 'submitted'
                             AND e.detail ->> 'previous_end_to_end_id' = OLD.end_to_end_id)) THEN
    RAISE EXCEPTION 'payment_orders: identity columns are immutable (the end-to-end id is renewed only by a new claim that keeps the old one)'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Rule 1, write-ahead: create_started_at is written right before the bank
  -- is asked to create the payment. While it is set the order stays where it
  -- is, and it is cleared only together with what the bank answered: the
  -- payment id, an unknown outcome, or a refusal or failure before sending,
  -- recorded as provider_error_code on the failed or released order.
  IF OLD.create_started_at IS NULL AND NEW.create_started_at IS NOT NULL THEN
    IF NOT (OLD.status = 'submitted' AND NEW.status = 'submitted'
            AND OLD.provider_payment_id IS NULL AND OLD.outcome_unknown_at IS NULL
            AND NEW.provider_error_code IS NULL
            AND NEW.batch_id IS NOT DISTINCT FROM OLD.batch_id) THEN
      RAISE EXCEPTION 'payment_orders: a create starts only on a claimed order the bank holds nothing for'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.create_started_at IS NOT NULL AND NEW.create_started_at IS NULL THEN
    IF NOT (NEW.provider_payment_id IS NOT NULL
            OR NEW.outcome_unknown_at IS NOT NULL
            OR (NEW.status IN ('approved', 'failed') AND NEW.provider_error_code IS NOT NULL)) THEN
      RAISE EXCEPTION 'payment_orders: a create in flight ends only with what the bank answered'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.create_started_at IS NOT NULL THEN
    IF NEW.create_started_at IS DISTINCT FROM OLD.create_started_at
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.batch_id IS DISTINCT FROM OLD.batch_id THEN
      RAISE EXCEPTION 'payment_orders: nothing moves an order while its create is in flight'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- The instruction is what a person attested and the bank received. It can
  -- only be edited while the order is a draft (un-approving an order moves it
  -- back to draft first, so the edit is attested again).
  IF OLD.status <> 'draft' AND (
       NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.requested_execution_date IS DISTINCT FROM OLD.requested_execution_date
       OR NEW.cash_account_id IS DISTINCT FROM OLD.cash_account_id
       OR NEW.debtor_snapshot IS DISTINCT FROM OLD.debtor_snapshot
       OR NEW.payee_type IS DISTINCT FROM OLD.payee_type
       OR NEW.payee_bankgiro IS DISTINCT FROM OLD.payee_bankgiro
       OR NEW.payee_plusgiro IS DISTINCT FROM OLD.payee_plusgiro
       OR NEW.payee_clearing IS DISTINCT FROM OLD.payee_clearing
       OR NEW.payee_account IS DISTINCT FROM OLD.payee_account
       OR NEW.payee_iban IS DISTINCT FROM OLD.payee_iban
       OR NEW.payee_bic IS DISTINCT FROM OLD.payee_bic
       OR NEW.payee_name IS DISTINCT FROM OLD.payee_name
       OR NEW.payee_source IS DISTINCT FROM OLD.payee_source
       OR NEW.payee_check IS DISTINCT FROM OLD.payee_check
       OR NEW.reference_type IS DISTINCT FROM OLD.reference_type
       OR NEW.reference IS DISTINCT FROM OLD.reference) THEN
    RAISE EXCEPTION 'payment_orders: the instruction can only change while the order is a draft (status %)', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  -- A signing: an order joins one before the bank has it; a payment the bank
  -- already holds may move to a new signing (a basket signed again without an
  -- order that dropped out); going back to approved leaves the signing.
  IF NEW.batch_id IS DISTINCT FROM OLD.batch_id THEN
    IF OLD.status IN ('draft', 'approved') THEN
      NULL;
    ELSIF OLD.status = 'submitted' AND NEW.status = 'submitted'
          AND NEW.batch_id IS NOT NULL
          AND OLD.provider_payment_id IS NOT NULL
          AND NEW.provider_payment_id IS NOT DISTINCT FROM OLD.provider_payment_id THEN
      NULL;
    ELSIF OLD.status = 'submitted' AND NEW.status = 'approved' AND NEW.batch_id IS NULL THEN
      NULL;
    ELSE
      RAISE EXCEPTION 'payment_orders: batch_id can only change before signing (status %)', OLD.status
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- Provider identity is written once. The payment id may be cleared only on
  -- the way back to approved, after the bank confirmed the cancel of exactly
  -- that payment (rule 2).
  IF OLD.provider IS NOT NULL AND NEW.provider IS DISTINCT FROM OLD.provider THEN
    RAISE EXCEPTION 'payment_orders: provider is written once'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id THEN
    IF NOT (NEW.provider_payment_id IS NULL
            AND OLD.status = 'submitted' AND NEW.status = 'approved'
            AND EXISTS (SELECT 1 FROM public.payment_order_events e
                         WHERE e.payment_order_id = OLD.id
                           AND e.company_id = OLD.company_id
                           AND e.event_type = 'provider_cancelled'
                           AND e.detail ->> 'provider_payment_id' = OLD.provider_payment_id)) THEN
      RAISE EXCEPTION 'payment_orders: provider_payment_id is written once and cleared only after the bank confirmed its cancel'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- Rule 1: an outcome nobody knows is resolved by the debit, the bank's own
  -- id, or a person's cancel, never by an automatic failure or re-approval.
  IF OLD.outcome_unknown_at IS NOT NULL THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NOT (NEW.status = 'executed' OR (NEW.status = 'cancelled' AND NEW.cancelled_by IS NOT NULL)) THEN
      RAISE EXCEPTION 'payment_orders: an order whose bank outcome is unknown is settled by its debit or cancelled by a person, not moved to %', NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'submitted' AND NEW.outcome_unknown_at IS NULL AND NEW.provider_payment_id IS NULL THEN
      RAISE EXCEPTION 'payment_orders: an unknown bank outcome is cleared only together with the bank''s payment id'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_allowed := CASE OLD.status
      WHEN 'draft' THEN ARRAY['approved', 'cancelled']
      WHEN 'approved' THEN ARRAY['draft', 'submitted', 'cancelled', 'failed']
      -- Back to 'approved' only when the bank holds nothing (checked below).
      WHEN 'submitted' THEN ARRAY['approved', 'awaiting_signature', 'awaiting_second_signer', 'accepted',
                                  'executed', 'rejected', 'cancelled', 'failed']
      -- Back to 'submitted' when a BankID signing was abandoned or timed out:
      -- the payment still exists at the bank and can be signed again.
      WHEN 'awaiting_signature' THEN ARRAY['submitted', 'awaiting_second_signer', 'accepted',
                                           'executed', 'rejected', 'cancelled', 'failed']
      WHEN 'awaiting_second_signer' THEN ARRAY['accepted', 'executed', 'rejected', 'cancelled', 'failed']
      WHEN 'accepted' THEN ARRAY['executed', 'rejected', 'cancelled', 'failed']
      ELSE ARRAY[]::text[]  -- executed, rejected, cancelled, failed are final
    END;
    IF NOT (NEW.status = ANY(v_allowed)) THEN
      RAISE EXCEPTION 'payment_orders: status % cannot move to %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'submitted' AND NEW.status = 'approved' AND NEW.provider_payment_id IS NOT NULL THEN
      RAISE EXCEPTION 'payment_orders: an order goes back to approved only when the bank holds no payment for it'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A claimed order without a payment id is cancelled only by a person,
    -- once its outcome is known to be unknown: a create in flight, or one
    -- that never started, ends on its own (rule 1).
    IF OLD.status = 'submitted' AND NEW.status = 'cancelled' AND NEW.provider_payment_id IS NULL
       AND NOT (OLD.outcome_unknown_at IS NOT NULL AND NEW.cancelled_by IS NOT NULL) THEN
      RAISE EXCEPTION 'payment_orders: a claimed order without a payment id is cancelled only by a person, once its bank outcome is unknown'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A signed payment is the bank's to end: until the bank answers that it is
    -- cancelled or rejected it may still carry it out, and an order ended here
    -- on anything less frees its invoice or salary to be paid a second time.
    -- The answer is on the order (provider_status: CANC, RJCT), written with
    -- the move or before it. The one other way is a person's word in
    -- resolve_payment_order, given two weeks on about a payment the bank no
    -- longer finds: its event, written before the move, names the payment.
    IF NEW.status IN ('cancelled', 'rejected', 'failed')
       AND OLD.provider_payment_id IS NOT NULL
       AND upper(coalesce(NEW.provider_status, '')) NOT IN ('CANC', 'RJCT')
       AND (OLD.status IN ('awaiting_second_signer', 'accepted')
            OR EXISTS (SELECT 1 FROM public.payment_order_batches b
                        WHERE b.id = OLD.batch_id
                          AND b.company_id = OLD.company_id
                          AND (b.signed_at IS NOT NULL OR b.status IN ('signed', 'awaiting_second_signer')))
            OR EXISTS (SELECT 1 FROM public.payment_orders s
                        WHERE s.batch_id = OLD.batch_id
                          AND s.company_id = OLD.company_id
                          AND s.signed_at IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM public.payment_order_events e
                        WHERE e.payment_order_id = OLD.id
                          AND e.company_id = OLD.company_id
                          AND e.event_type = 'cancelled'
                          AND e.detail ->> 'resolution' = 'not_at_bank'
                          AND e.detail ->> 'provider_payment_id' = OLD.provider_payment_id) THEN
      RAISE EXCEPTION 'payment_orders: this payment is signed, so the bank may still pay it and it is not moved from % to % on our word. It ends on the bank''s answer that it is cancelled or rejected (provider_status CANC or RJCT on the order), or through resolve_payment_order, once the bank no longer finds it two weeks after the signing', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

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
    ELSE
      RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                                'details', jsonb_build_object('status', v_order.status,
                                                              'has_payment_id', v_order.provider_payment_id IS NOT NULL,
                                                              'outcome_unknown', v_order.outcome_unknown_at IS NOT NULL));
    END IF;
    -- The event before the move: the lifecycle trigger ends a signed payment
    -- on the bank's answer, or on this event of it.
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
    VALUES
      (p_company_id, p_order_id, 'cancelled', v_order.status, 'cancelled', v_actor,
       jsonb_strip_nulls(jsonb_build_object('resolution', 'not_at_bank', 'by', 'person', 'bank_answer', v_answer,
                                            'provider_payment_id', v_order.provider_payment_id)));
    UPDATE public.payment_orders
       SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor, outcome_unknown_at = NULL
     WHERE id = p_order_id;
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
