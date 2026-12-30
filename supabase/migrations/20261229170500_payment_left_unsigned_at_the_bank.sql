-- pg-test: tests/pg/payment-orders.pg.test.ts
--
-- A payment the bank keeps unsigned no longer locks its order.
--
-- When a BankID signing stops, each of its payments is cancelled at the bank
-- and its order goes back to approved, once the bank has confirmed the cancel
-- (rule 2 of 20261010090000). Some banks confirm it minutes later, and some
-- never: they answer the cancel with an error, or want it signed, and go on
-- answering that they have only received the payment (RCVD). The order then
-- stayed in payment until a person found it and cancelled it.
--
-- A bank carries out nothing unsigned, so such a payment is over once nobody
-- can have signed it: the bank said how its BankID ended (the provider starts
-- no second one on the payment), or none was ever started. One whose BankID
-- nobody could follow to its end may be signed, since a bank can answer RCVD
-- for hours after a signature: it stays until the bank ends it or a person
-- cancels it. The application decides that, from the signing's history and a
-- fresh read at the bank (releaseKeptPayment,
-- src/lib/payments/orders/release.ts). The order then goes back to approved and
-- is signed as a new payment, and the old one is left at the bank as it is.
--
-- This migration:
--   1. widens payment_order_events.event_type by 'left_unsigned': the record
--      that a payment was let go that way, with what its debit would carry: the
--      end-to-end id, the day, the amount and the account, which the order can
--      have others of by its next payment (listPaymentsPaidTwice,
--      src/lib/worklist/paid-twice.ts).
--      Never 'provider_cancelled', which says that the bank cancelled it;
--   2. lets enforce_payment_order_lifecycle clear a payment id on that event
--      too;
--   3. lets release_payment_order write it. The bank's own status decides:
--      with RCVD or PDNG, which no caller passed with a payment before, the
--      payment is left unsigned, and only out of a signing that stopped and
--      that nobody signed. The released event then names it as
--      unsigned_payment_id;
--   4. lets payment_order_payee_check count such an order as one that reached
--      the bank, as it does one whose payment was cancelled there.
--
-- Bodies copied from the newest definitions, the ones production runs:
-- 20261223130500 (2), 20261016180000 (3) and 20261010090000 (4). Same
-- signatures, search_path, SECURITY DEFINER and grants. No data changes.

-- The writers of the table changed below wait at most this long.
SELECT set_config('lock_timeout', '5s', true);

-- ---------------------------------------------------------------------------
-- 1. One more event on a payment order: 'left_unsigned'
-- ---------------------------------------------------------------------------
-- The list is the CHECK on payment_order_events.event_type (newest:
-- 20261224063700); this widens it by that value and changes nothing else. One
-- statement, so the old check is never dropped without the new one.
ALTER TABLE public.payment_order_events
  DROP CONSTRAINT IF EXISTS payment_order_events_event_type_check,
  ADD CONSTRAINT payment_order_events_event_type_check CHECK (event_type IN (
    'created', 'edited', 'approved', 'unapproved', 'submitted',
    'signing_started', 'status_changed', 'cancel_requested',
    'cancelled', 'matched', 'unmatched', 'error',
    'outcome_unknown', 'provider_cancelled', 'released', 'rebatched',
    'invoice_closed', 'recreated_after_expired_signing', 'claims_released',
    'earlier_pay_answered', 'left_unsigned')) NOT VALID;
ALTER TABLE public.payment_order_events
  VALIDATE CONSTRAINT payment_order_events_event_type_check;

-- ---------------------------------------------------------------------------
-- 2. enforce_payment_order_lifecycle(): the payment id is cleared on it too
-- ---------------------------------------------------------------------------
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
  -- that payment (rule 2), or once it was left there unsigned with nobody who
  -- can have signed it (release_payment_order).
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
                           AND e.event_type IN ('provider_cancelled', 'left_unsigned')
                           AND e.detail ->> 'provider_payment_id' = OLD.provider_payment_id)) THEN
      RAISE EXCEPTION 'payment_orders: provider_payment_id is written once and cleared only after the bank confirmed its cancel, or once it was left there unsigned'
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
       AND (OLD.signed_at IS NOT NULL
            OR OLD.status IN ('awaiting_second_signer', 'accepted')
            OR EXISTS (SELECT 1 FROM public.payment_order_batches b
                        WHERE b.id = OLD.batch_id
                          AND b.company_id = OLD.company_id
                          AND (b.signed_at IS NOT NULL OR b.status IN ('signed', 'awaiting_second_signer'))))
       AND NOT EXISTS (SELECT 1 FROM public.payment_order_events e
                        WHERE e.payment_order_id = OLD.id
                          AND e.company_id = OLD.company_id
                          AND e.event_type = 'cancelled'
                          AND e.detail ->> 'resolution' = 'not_at_bank'
                          AND e.detail ->> 'provider_payment_id' = OLD.provider_payment_id) THEN
      RAISE EXCEPTION 'payment_orders: this payment is signed, so the bank may still pay it and it is not moved from % to % on our word. It ends on the bank''s answer that it is cancelled or rejected (provider_status CANC or RJCT on the order), or through resolve_payment_order, two weeks after the signing, when the bank does not find it or can no longer be asked', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. release_payment_order(): a payment the bank holds unsigned
-- ---------------------------------------------------------------------------
-- As before for a create that failed and for a payment the bank cancelled. A
-- payment the bank answers RCVD or PDNG for is let go only while its signing
-- has stopped ('failed') and nobody signed it; otherwise 'moved'.
CREATE OR REPLACE FUNCTION public.release_payment_order(
  p_company_id          uuid,
  p_order_id            uuid,
  p_batch_id            uuid,
  p_provider_payment_id text,
  p_provider_status     text,
  p_reason              text,
  p_error_code          text DEFAULT NULL,
  p_user_id             uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_order    public.payment_orders%ROWTYPE;
  v_invoice  public.supplier_invoices%ROWTYPE;
  v_reason   text;
  -- What the bank answers for a payment it holds unsigned (isUnsignedProviderStatus, connect.ts).
  v_unsigned boolean := p_provider_payment_id IS NOT NULL AND upper(coalesce(p_provider_status, '')) IN ('RCVD', 'PDNG');
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'unauthorized: payment orders are released by the server only' USING ERRCODE = '42501';
  END IF;

  -- The invoice before the order (the claim's lock order).
  SELECT si.* INTO v_invoice
    FROM public.supplier_invoices si
   WHERE si.company_id = p_company_id
     AND si.id = (SELECT po.supplier_invoice_id FROM public.payment_orders po
                   WHERE po.id = p_order_id AND po.company_id = p_company_id)
     FOR UPDATE;
  SELECT * INTO v_order
    FROM public.payment_orders po
   WHERE po.id = p_order_id AND po.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND
     OR v_order.batch_id IS DISTINCT FROM p_batch_id
     OR v_order.status NOT IN ('submitted', 'awaiting_signature')
     OR v_order.provider_payment_id IS DISTINCT FROM p_provider_payment_id
     OR v_order.outcome_unknown_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'moved');
  END IF;
  IF v_order.create_started_at IS NOT NULL AND p_error_code IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_in_progress');
  END IF;
  -- Left at the bank unsigned: only out of a signing that stopped, and that nobody signed.
  IF v_unsigned AND NOT (v_order.status = 'submitted' AND v_order.signed_at IS NULL
                         AND EXISTS (SELECT 1 FROM public.payment_order_batches b
                                      WHERE b.id = v_order.batch_id
                                        AND b.company_id = v_order.company_id
                                        AND b.status = 'failed'
                                        AND b.signed_at IS NULL)) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'moved');
  END IF;

  IF p_provider_payment_id IS NOT NULL THEN
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, batch_id, event_type, provider_status, actor_user_id, detail)
    VALUES
      (p_company_id, p_order_id, p_batch_id, CASE WHEN v_unsigned THEN 'left_unsigned' ELSE 'provider_cancelled' END, p_provider_status, p_user_id,
       jsonb_strip_nulls(jsonb_build_object('provider_payment_id', p_provider_payment_id, 'reason', p_reason)
                         || CASE WHEN v_unsigned
                              THEN jsonb_build_object('end_to_end_id', v_order.end_to_end_id,
                                                      'requested_execution_date', v_order.requested_execution_date,
                                                      'amount', v_order.amount,
                                                      'fx_total_amount', v_order.fx_total_amount,
                                                      'cash_account_id', v_order.cash_account_id)
                              ELSE '{}'::jsonb
                            END));
  END IF;

  IF v_order.status = 'awaiting_signature' THEN
    UPDATE public.payment_orders SET status = 'submitted' WHERE id = p_order_id;
  END IF;
  UPDATE public.payment_orders
     SET status = 'approved',
         batch_id = NULL,
         provider_payment_id = NULL,
         provider_payment_product = NULL,
         provider_status = coalesce(p_provider_status, provider_status),
         provider_status_at = CASE WHEN p_provider_status IS NOT NULL THEN now() ELSE provider_status_at END,
         provider_error_code = coalesce(p_error_code, provider_error_code),
         create_started_at = NULL
   WHERE id = p_order_id;
  INSERT INTO public.payment_order_events
    (company_id, payment_order_id, batch_id, event_type, from_status, to_status, actor_user_id, detail)
  VALUES
    (p_company_id, p_order_id, p_batch_id, 'released', 'submitted', 'approved', p_user_id,
     jsonb_strip_nulls(jsonb_build_object('reason', p_reason, 'code', p_error_code,
                                          CASE WHEN v_unsigned THEN 'unsigned_payment_id' ELSE 'cancelled_payment_id' END, p_provider_payment_id)));

  -- Rule 2: nothing left to pay means nothing left to sign. An order that
  -- pays no invoice (skattekonto) has nothing that closes under it.
  v_reason := CASE
    WHEN v_order.purpose <> 'supplier_invoice' THEN NULL
    WHEN v_invoice.id IS NULL THEN 'invoice_missing'
    WHEN v_invoice.is_credit_note THEN 'invoice_credit_note'
    WHEN v_invoice.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue') THEN 'invoice_' || v_invoice.status
    WHEN v_order.amount > v_invoice.remaining_amount + 0.005 THEN 'amount_exceeds_remaining'
  END;
  IF v_reason IS NOT NULL THEN
    UPDATE public.payment_orders
       SET status = 'cancelled',
           cancelled_at = now(),
           cancelled_by = p_user_id
     WHERE id = p_order_id;
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
    VALUES
      (p_company_id, p_order_id, 'cancelled', 'approved', 'cancelled', p_user_id,
       jsonb_build_object('reason', v_reason));
    RETURN jsonb_build_object('ok', true, 'status', 'cancelled');
  END IF;
  RETURN jsonb_build_object('ok', true, 'status', 'approved');
END;
$function$;

REVOKE ALL ON FUNCTION public.release_payment_order(uuid, uuid, uuid, text, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_payment_order(uuid, uuid, uuid, text, text, text, text, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 4. payment_order_payee_check(): it reached the bank all the same
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.payment_order_payee_check(
  p_company_id          uuid,
  p_supplier_invoice_id uuid,
  p_payee_source        text,
  p_payee_type          text,
  p_bankgiro            text,
  p_plusgiro            text,
  p_clearing            text,
  p_account             text,
  p_iban                text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path TO 'public'
AS $$
DECLARE
  v_chosen       text := public.payment_order_payee_key(p_payee_type, p_bankgiro, p_plusgiro, p_clearing, p_account, p_iban);
  v_invoice      public.supplier_invoices%ROWTYPE;
  v_supplier     public.suppliers%ROWTYPE;
  v_free         text[];
  v_card_free    text;
  v_invoice_same text;
  v_card_same    text;
  v_stated       text;
  v_card         text;
BEGIN
  SELECT * INTO v_invoice FROM public.supplier_invoices
   WHERE id = p_supplier_invoice_id AND company_id = p_company_id;
  IF NOT FOUND OR v_chosen IS NULL THEN
    RETURN 'mismatch';
  END IF;
  SELECT * INTO v_supplier FROM public.suppliers
   WHERE id = v_invoice.supplier_id AND company_id = p_company_id;

  v_free := regexp_match(btrim(coalesce(v_supplier.bank_account, '')), '^(\d{4}|8\d{4})[-\s]+([\d\s-]{5,15})$');
  v_card_free := CASE WHEN v_free IS NOT NULL
                      THEN 'bank_account:' || v_free[1] || ':' || regexp_replace(v_free[2], '\D', '', 'g') END;

  v_invoice_same := public.payment_order_payee_key(p_payee_type, v_invoice.payee_bankgiro, v_invoice.payee_plusgiro,
                                                   v_invoice.payee_clearing, v_invoice.payee_account, v_invoice.payee_iban);
  v_card_same := CASE WHEN p_payee_type = 'bank_account'
                      THEN coalesce(public.payment_order_payee_key('bank_account', NULL, NULL, v_supplier.clearing_number,
                                                                    v_supplier.account_number, NULL),
                                    v_card_free)
                      ELSE public.payment_order_payee_key(p_payee_type, v_supplier.bankgiro, v_supplier.plusgiro,
                                                          NULL, NULL, v_supplier.iban) END;

  -- coalesce: a source that names no account of this type compares as NULL,
  -- which must read as a mismatch, never as "not refused".
  IF NOT coalesce((p_payee_source = 'invoice' AND v_chosen = v_invoice_same)
                  OR (p_payee_source = 'supplier' AND v_chosen = v_card_same), false) THEN
    RETURN 'mismatch';
  END IF;

  v_stated := coalesce(
    public.payment_order_payee_key('bankgiro', v_invoice.payee_bankgiro, NULL, NULL, NULL, NULL),
    public.payment_order_payee_key('plusgiro', NULL, v_invoice.payee_plusgiro, NULL, NULL, NULL),
    public.payment_order_payee_key('bank_account', NULL, NULL, v_invoice.payee_clearing, v_invoice.payee_account, NULL),
    public.payment_order_payee_key('iban', NULL, NULL, NULL, NULL, v_invoice.payee_iban));
  v_card := coalesce(
    public.payment_order_payee_key('bankgiro', v_supplier.bankgiro, NULL, NULL, NULL, NULL),
    public.payment_order_payee_key('plusgiro', NULL, v_supplier.plusgiro, NULL, NULL, NULL),
    public.payment_order_payee_key('bank_account', NULL, NULL, v_supplier.clearing_number, v_supplier.account_number, NULL),
    v_card_free);

  IF v_stated IS NOT NULL AND v_card IS NOT NULL AND v_stated <> v_card THEN
    RETURN 'changed';
  END IF;

  -- approved_by is set only by a person's approval (a session route with MFA;
  -- an agent may prepare an order, never approve it).
  IF EXISTS (
       SELECT 1
         FROM public.payment_orders po
         JOIN public.supplier_invoices si ON si.id = po.supplier_invoice_id AND si.company_id = po.company_id
        WHERE po.company_id = p_company_id
          AND si.supplier_id = v_invoice.supplier_id
          AND po.approved_by IS NOT NULL
          AND (po.provider_payment_id IS NOT NULL
               OR EXISTS (SELECT 1 FROM public.payment_order_events e
                           WHERE e.payment_order_id = po.id
                             AND e.company_id = po.company_id
                             AND e.event_type IN ('provider_cancelled', 'left_unsigned')))
          AND public.payment_order_payee_key(po.payee_type, po.payee_bankgiro, po.payee_plusgiro,
                                             po.payee_clearing, po.payee_account, po.payee_iban) = v_chosen) THEN
    RETURN 'known';
  END IF;
  RETURN 'new';
END;
$$;

REVOKE ALL ON FUNCTION public.payment_order_payee_check(uuid, uuid, text, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
