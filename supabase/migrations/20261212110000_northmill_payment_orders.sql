-- pg-test: covered-by tests/pg/northmill-payment-orders.pg.test.ts
-- Fork-only Northmill orders reuse the existing audit, approval and bank lifecycle.
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_provider_check;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_provider_check
  CHECK (provider IN ('open_payments', 'northmill'));
ALTER TABLE public.payment_order_batches DROP CONSTRAINT payment_order_batches_provider_check;
ALTER TABLE public.payment_order_batches ADD CONSTRAINT payment_order_batches_provider_check
  CHECK (provider IN ('open_payments', 'northmill'));
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_purpose_check;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_purpose_check
  CHECK (purpose IN ('supplier_invoice', 'skattekonto', 'salary', 'manual', 'account_transfer'));
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_payee_source_check;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_payee_source_check
  CHECK (payee_source IN ('invoice', 'supplier', 'skatteverket', 'employee', 'manual', 'transfer'));
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_payee_type_check;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_payee_type_check
  CHECK (payee_type IN ('bankgiro', 'plusgiro', 'bank_account', 'iban', 'own_account'));
ALTER TABLE public.payment_orders DROP CONSTRAINT payment_orders_payee_fields_match;
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_payee_fields_match CHECK (
  (payee_type = 'bankgiro' AND payee_bankgiro IS NOT NULL)
  OR (payee_type = 'plusgiro' AND payee_plusgiro IS NOT NULL)
  OR (payee_type = 'bank_account' AND payee_clearing IS NOT NULL AND payee_account IS NOT NULL)
  OR (payee_type = 'iban' AND payee_iban IS NOT NULL)
  OR (payee_type = 'own_account' AND purpose = 'account_transfer')
);
ALTER TABLE public.payment_orders ADD COLUMN transfer_snapshot jsonb;
COMMENT ON COLUMN public.payment_orders.transfer_snapshot IS
  'Immutable Northmill transfer review, including company, source and own destination mappings. Contains no login or signing tokens.';
ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_transfer_shape CHECK (
  CASE WHEN purpose = 'account_transfer' THEN
    provider IS NOT DISTINCT FROM 'northmill' AND payee_source = 'transfer'
    AND supplier_invoice_id IS NULL AND salary_run_id IS NULL AND employee_id IS NULL
    AND currency = 'SEK' AND reference_type = 'message'
    AND coalesce(jsonb_typeof(transfer_snapshot) = 'object', false)
    AND coalesce(transfer_snapshot->>'company_id' = company_id::text, false)
    AND coalesce(transfer_snapshot->'from'->>'cash_account_id' = cash_account_id::text, false)
    AND coalesce((transfer_snapshot->>'amount_ore')::numeric = amount * 100, false)
    AND coalesce((transfer_snapshot->>'execution_date')::date = requested_execution_date, false)
    AND coalesce(transfer_snapshot->>'message' = reference, false)
    AND coalesce(payee_name = CASE WHEN transfer_snapshot->>'kind' = 'internal'
      THEN transfer_snapshot->'to'->>'name' ELSE transfer_snapshot->'recipient'->>'name' END, false)
    AND coalesce(CASE WHEN payee_type = 'bank_account' THEN
      payee_clearing = CASE WHEN transfer_snapshot->>'kind' = 'internal'
        THEN transfer_snapshot->'to'->>'clearing' ELSE transfer_snapshot->'recipient'->>'clearing' END
      AND payee_account = CASE WHEN transfer_snapshot->>'kind' = 'internal'
        THEN transfer_snapshot->'to'->>'account' ELSE transfer_snapshot->'recipient'->>'account' END
    ELSE payee_type = 'own_account' AND transfer_snapshot->>'kind' = 'internal' END, false)
    AND coalesce(debtor_snapshot->'northmill' = transfer_snapshot->'from', false)
    AND coalesce(transfer_snapshot->>'kind' IN ('internal', 'external'), false)
    AND coalesce(CASE WHEN transfer_snapshot->>'kind' = 'internal' THEN
      coalesce(jsonb_typeof(transfer_snapshot->'to') = 'object', false)
      AND coalesce(transfer_snapshot->'to'->>'cash_account_id' <> cash_account_id::text, false)
      AND coalesce(transfer_snapshot->'to'->>'ledger_account' <> transfer_snapshot->'from'->>'ledger_account', false)
      AND payee_type IN ('own_account', 'bank_account')
    ELSE payee_type = 'bank_account' AND transfer_snapshot->'to' = 'null'::jsonb END, false)
  ELSE transfer_snapshot IS NULL AND payee_type <> 'own_account' AND payee_source <> 'transfer' END
);

CREATE FUNCTION public.northmill_transfer_fingerprint(p_plan jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT md5((p_plan - 'digest' #- '{from,updated_at}' #- '{to,updated_at}'
    #- '{from,name}' #- '{to,name}' #- '{from,bank_name}' #- '{to,bank_name}' #- '{recipient,name}')::text)
$$;
REVOKE ALL ON FUNCTION public.northmill_transfer_fingerprint(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.northmill_transfer_fingerprint(jsonb) TO service_role;

CREATE UNIQUE INDEX uq_payment_orders_open_transfer ON public.payment_orders
  (company_id, public.northmill_transfer_fingerprint(transfer_snapshot))
  WHERE purpose = 'account_transfer' AND status NOT IN ('cancelled', 'failed', 'rejected')
    AND (status <> 'executed' OR matched_at IS NULL);

-- One check for saving, approving and claiming a transfer. Account configuration
-- writers cannot change a reviewed mapping while this transaction uses it.
CREATE FUNCTION public.northmill_transfer_mapping_refusal(p_company_id uuid, p_plan jsonb)
RETURNS text LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_from public.cash_accounts%ROWTYPE;
  v_to public.cash_accounts%ROWTYPE;
  v_internal boolean := p_plan->>'kind' = 'internal';
BEGIN
  IF p_plan->>'company_id' IS DISTINCT FROM p_company_id::text THEN RETURN 'account_not_found'; END IF;
  PERFORM ca.id FROM public.cash_accounts ca WHERE ca.company_id = p_company_id
    AND ca.id IN ((p_plan->'from'->>'cash_account_id')::uuid, (p_plan->'to'->>'cash_account_id')::uuid)
    ORDER BY ca.id FOR SHARE;
  SELECT * INTO v_from FROM public.cash_accounts
    WHERE company_id = p_company_id AND id = (p_plan->'from'->>'cash_account_id')::uuid;
  IF NOT FOUND THEN RETURN 'account_not_found'; END IF;
  IF v_internal THEN
    SELECT * INTO v_to FROM public.cash_accounts
      WHERE company_id = p_company_id AND id = (p_plan->'to'->>'cash_account_id')::uuid;
    IF NOT FOUND THEN RETURN 'account_not_found'; END IF;
  END IF;
  IF v_from.updated_at IS DISTINCT FROM (p_plan->'from'->>'updated_at')::timestamptz
    OR v_from.ledger_account IS DISTINCT FROM p_plan->'from'->>'ledger_account'
    OR (v_internal AND (v_to.updated_at IS DISTINCT FROM (p_plan->'to'->>'updated_at')::timestamptz
      OR v_to.ledger_account IS DISTINCT FROM p_plan->'to'->>'ledger_account')) THEN RETURN 'mapping_changed'; END IF;
  IF NOT v_from.enabled OR v_from.kind <> 'bank' OR v_from.currency <> 'SEK'
    OR v_from.bank_connection_id IS NOT NULL OR lower(coalesce(v_from.bank_name, '')) NOT LIKE '%northmill%'
    OR (v_internal AND (NOT v_to.enabled OR v_to.kind <> 'bank' OR v_to.currency <> 'SEK'
      OR v_from.id = v_to.id OR v_from.ledger_account = v_to.ledger_account)) THEN RETURN 'mapping_required'; END IF;
  PERFORM account_number FROM public.chart_of_accounts
    WHERE company_id = p_company_id AND is_active
      AND account_number IN (v_from.ledger_account, v_to.ledger_account)
    ORDER BY account_number FOR SHARE;
  IF NOT EXISTS (SELECT 1 FROM public.chart_of_accounts WHERE company_id = p_company_id
        AND account_number = v_from.ledger_account AND is_active)
    OR (v_internal AND NOT EXISTS (SELECT 1 FROM public.chart_of_accounts WHERE company_id = p_company_id
        AND account_number = v_to.ledger_account AND is_active)) THEN RETURN 'mapping_required'; END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.northmill_transfer_mapping_refusal(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.northmill_transfer_mapping_refusal(uuid,jsonb) TO service_role;

CREATE FUNCTION public.freeze_northmill_transfer_order() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.transfer_snapshot IS DISTINCT FROM OLD.transfer_snapshot THEN
    RAISE EXCEPTION 'payment_orders: transfer review is immutable; cancel and prepare again'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.purpose = 'account_transfer' AND NEW.status IN ('approved', 'submitted') AND NEW.status IS DISTINCT FROM OLD.status
    AND public.northmill_transfer_mapping_refusal(NEW.company_id, NEW.transfer_snapshot) IS NOT NULL THEN
    RAISE EXCEPTION 'payment_orders: transfer mappings changed; review again'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER freeze_northmill_transfer_order BEFORE UPDATE ON public.payment_orders
  FOR EACH ROW EXECUTE FUNCTION public.freeze_northmill_transfer_order();
REVOKE ALL ON FUNCTION public.freeze_northmill_transfer_order() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.claim_payment_orders_for_signing(
  p_company_id uuid,
  p_order_ids  uuid[],
  p_provider   text,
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
  v_ids         uuid[];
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

  SELECT array_agg(DISTINCT x) INTO v_ids FROM unnest(p_order_ids) AS x WHERE x IS NOT NULL;
  IF v_ids IS NULL OR (p_provider IS NULL OR p_provider NOT IN ('open_payments', 'northmill')) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'orders and a known provider are required');
  END IF;

  -- Invoices first, then orders, the order every writer that touches both
  -- takes them in (an invoice UPDATE firing
  -- cancel_open_payment_orders_for_closed_invoice, create_payment_orders, the
  -- rebatch, the settlement triggers): two of them wait for each other in
  -- turn instead of each holding what the other needs.
  PERFORM si.id
     FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id
      AND si.id IN (SELECT po.supplier_invoice_id FROM public.payment_orders po
                     WHERE po.company_id = p_company_id AND po.id = ANY(v_ids))
    ORDER BY si.id
    FOR UPDATE;
  PERFORM po.id
     FROM public.payment_orders po
    WHERE po.company_id = p_company_id AND po.id = ANY(v_ids)
    ORDER BY po.id
    FOR UPDATE;

  SELECT jsonb_agg(x.id) INTO v_details
    FROM unnest(v_ids) AS x(id)
   WHERE NOT EXISTS (SELECT 1 FROM public.payment_orders po WHERE po.id = x.id AND po.company_id = p_company_id);
  IF v_details IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'details', v_details);
  END IF;

  SELECT jsonb_agg(jsonb_build_object('id', po.id, 'status', po.status)) INTO v_details
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids) AND po.status <> 'approved';
  IF v_details IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_approved', 'details', v_details);
  END IF;

  IF (SELECT count(DISTINCT po.cash_account_id) FROM public.payment_orders po
       WHERE po.company_id = p_company_id AND po.id = ANY(v_ids)) > 1 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'mixed_accounts', 'details', 'one signing pays from one account');
  END IF;
  IF (SELECT count(DISTINCT po.currency) FROM public.payment_orders po
       WHERE po.company_id = p_company_id AND po.id = ANY(v_ids)) > 1 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'mixed_currency', 'details', 'one signing pays in one currency');
  END IF;

  -- Still owed: the payable list matches PAYABLE_SUPPLIER_INVOICE_STATUSES.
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

  IF EXISTS (SELECT 1 FROM public.payment_orders po
      WHERE po.company_id = p_company_id AND po.id = ANY(v_ids)
        AND po.provider IS NOT NULL AND po.provider IS DISTINCT FROM p_provider) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'provider_mismatch');
  END IF;

  SELECT count(*), round(sum(po.amount), 2), min(po.currency)
    INTO v_count, v_total, v_currency
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);

  INSERT INTO public.payment_order_batches
    (company_id, user_id, provider, signing_target, status, order_count, total_amount, currency)
  VALUES
    (p_company_id, v_actor, p_provider, CASE WHEN v_count > 1 THEN 'basket' ELSE 'payment' END,
     'created', v_count, v_total, v_currency)
  RETURNING * INTO v_batch;

  -- An order claimed before (its payment cancelled at the bank, or never
  -- sent) gets a new end-to-end id: a bank may refuse a repeated one. The
  -- event keeps the old id first, so a debit that still carries it settles.
  INSERT INTO public.payment_order_events (company_id, payment_order_id, batch_id, event_type, from_status, to_status, actor_user_id, detail)
  SELECT p_company_id, po.id, v_batch.id, 'submitted', 'approved', 'submitted', v_actor,
         CASE WHEN po.submitted_at IS NOT NULL
              THEN jsonb_build_object('previous_end_to_end_id', po.end_to_end_id)
              ELSE '{}'::jsonb END
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);

  UPDATE public.payment_orders po
     SET status = 'submitted',
         provider = p_provider,
         batch_id = v_batch.id,
         submitted_by = v_actor,
         submitted_at = now(),
         end_to_end_id = CASE WHEN po.submitted_at IS NOT NULL
                              THEN 'ACC' || replace(gen_random_uuid()::text, '-', '')
                              ELSE po.end_to_end_id END,
         -- A new attempt starts without the last one's answer (rule 1).
         provider_error_code = NULL,
         provider_error_message = NULL
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);

  SELECT jsonb_agg(to_jsonb(po) ORDER BY po.id) INTO v_orders
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.id = ANY(v_ids);

  RETURN jsonb_build_object('ok', true, 'batch', to_jsonb(v_batch), 'orders', v_orders);
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_payment_orders_for_signing(uuid, uuid[], text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_payment_orders_for_signing(uuid, uuid[], text, uuid) TO service_role;


-- Only the application service role may pass a freshly resolved review. The browser
-- passes input and a digest, never an arbitrary routing snapshot to this RPC.
CREATE FUNCTION public.create_northmill_transfer_order(
  p_company_id uuid, p_user_id uuid, p_plan jsonb, p_idempotency_key text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := p_user_id;
  v_role text;
  v_from public.cash_accounts%ROWTYPE;
  v_to public.cash_accounts%ROWTYPE;
  v_prior public.payment_orders%ROWTYPE;
  v_order public.payment_orders%ROWTYPE;
  v_target jsonb;
  v_internal boolean;
  v_native boolean;
  v_amount numeric;
  v_refusal text;
BEGIN
  -- EXECUTE is service-role only, and the actor must still be a writer here.
  IF coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role', '') IN ('authenticated', 'anon') THEN
    v_actor := auth.uid();
  END IF;
  SELECT role INTO v_role FROM public.company_members
    WHERE company_id = p_company_id AND user_id = v_actor;
  IF v_actor IS NULL OR v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'unauthorized: transfer requires a company writer' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.company_settings WHERE company_id = p_company_id AND is_sandbox) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'sandbox');
  END IF;
  IF p_idempotency_key IS NULL OR length(p_idempotency_key) NOT BETWEEN 1 AND 200
    OR jsonb_typeof(p_plan) IS DISTINCT FROM 'object'
    OR p_plan->>'company_id' IS DISTINCT FROM p_company_id::text
    OR coalesce(p_plan->>'kind', '') NOT IN ('internal', 'external')
    OR coalesce(p_plan->>'digest', '') !~ '^[0-9a-f]{64}$'
    OR coalesce(p_plan->>'amount_ore', '') !~ '^[0-9]{1,12}$'
    OR coalesce(p_plan->>'execution_date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    OR coalesce(length(p_plan->>'message'), 0) NOT BETWEEN 1 AND 120 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload');
  END IF;
  v_amount := (p_plan->>'amount_ore')::numeric / 100;
  IF v_amount <= 0 THEN RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload'); END IF;
  v_internal := p_plan->>'kind' = 'internal';
  -- No invoice to serialize on: one create per company, including concurrent replays.
  PERFORM pg_advisory_xact_lock(hashtextextended('northmill-transfer:' || p_company_id::text, 0));
  SELECT * INTO v_prior FROM public.payment_orders
    WHERE company_id = p_company_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_prior.purpose <> 'account_transfer' OR v_prior.transfer_snapshot IS DISTINCT FROM p_plan THEN
      RETURN jsonb_build_object('ok', false, 'code', 'idempotency_mismatch');
    END IF;
    RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_prior), 'replayed', true);
  END IF;
  IF (p_plan->>'execution_date')::date < (now() AT TIME ZONE 'Europe/Stockholm')::date THEN
    RETURN jsonb_build_object('ok', false, 'code', 'past_date');
  END IF;
  v_refusal := public.northmill_transfer_mapping_refusal(p_company_id,p_plan);
  IF v_refusal IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_refusal); END IF;
  SELECT * INTO v_from FROM public.cash_accounts
    WHERE company_id = p_company_id AND id = (p_plan->'from'->>'cash_account_id')::uuid;
  IF v_internal THEN
    SELECT * INTO v_to FROM public.cash_accounts
      WHERE company_id = p_company_id AND id = (p_plan->'to'->>'cash_account_id')::uuid;
  END IF;
  v_native := v_internal AND v_to.bank_connection_id IS NULL
    AND lower(coalesce(v_to.bank_name, '')) LIKE '%northmill%';
  v_target := CASE WHEN v_internal THEN p_plan->'to' ELSE p_plan->'recipient' END;
  IF v_target IS NULL OR coalesce(length(v_target->>'name'), 0) NOT BETWEEN 1 AND 140
    OR (NOT v_native AND (coalesce(v_target->>'clearing', '') !~ '^[0-9]{4,5}$'
      OR coalesce(v_target->>'account', '') !~ '^[0-9]{1,17}$')) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'routing_missing');
  END IF;
  SELECT * INTO v_prior FROM public.payment_orders
    WHERE company_id = p_company_id AND purpose = 'account_transfer'
      AND status NOT IN ('cancelled', 'failed', 'rejected')
      AND (status <> 'executed' OR matched_at IS NULL)
      AND public.northmill_transfer_fingerprint(transfer_snapshot)
        = public.northmill_transfer_fingerprint(p_plan);
  IF FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'already_in_payment', 'order_id', v_prior.id); END IF;
  INSERT INTO public.payment_orders (
    company_id, user_id, purpose, status, amount, currency, requested_execution_date,
    cash_account_id, debtor_snapshot, payee_type, payee_clearing, payee_account, payee_name,
    payee_source, payee_check, reference_type, reference, idempotency_key, provider, transfer_snapshot
  ) VALUES (
    p_company_id, v_actor, 'account_transfer', 'draft', v_amount, 'SEK', (p_plan->>'execution_date')::date,
    v_from.id, jsonb_build_object('iban', coalesce(v_from.iban, ''), 'bban', v_from.bban,
      'bic', '', 'name', v_from.name, 'currency', 'SEK', 'bank_name', v_from.bank_name, 'northmill', p_plan->'from'),
    CASE WHEN v_native THEN 'own_account' ELSE 'bank_account' END,
    CASE WHEN v_native THEN NULL ELSE v_target->>'clearing' END,
    CASE WHEN v_native THEN NULL ELSE v_target->>'account' END, v_target->>'name',
    'transfer', 'new', 'message', p_plan->>'message', p_idempotency_key, 'northmill', p_plan
  ) RETURNING * INTO v_order;
  INSERT INTO public.payment_order_events(company_id, payment_order_id, event_type, to_status, actor_user_id, detail)
    VALUES (p_company_id, v_order.id, 'created', 'draft', v_actor,
      jsonb_build_object('review_digest', p_plan->>'digest', 'kind', p_plan->>'kind'));
  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_order), 'replayed', false);
END $$;
REVOKE ALL ON FUNCTION public.create_northmill_transfer_order(uuid, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_northmill_transfer_order(uuid, uuid, jsonb, text) TO service_role;
