-- pg-test: tests/pg/supplier-auto-debit-payment-exclusion.pg.test.ts
-- "Dras automatiskt" and a payment never both carry one supplier invoice.
--
-- Why
--
-- A supplier invoice marked auto_debit is paid by the supplier's own debit
-- (autogiro, account debit). The application keeps such an invoice out of
-- payment files and bank payments, and keeps the mark off an invoice that a
-- payment file or a bank payment already carries. Both checks read a moment
-- before the other side writes, so a payment and the mark made in the same
-- instant could both land, and the invoice would be paid twice:
--
--   * the mark is checked (no payment), a payment is created and committed,
--     then the mark is written: create_payment_orders() and
--     create_supplier_payment_batch() lock the invoice row but never read
--     auto_debit;
--   * the mark is written and committed after the payment's own reading of
--     the invoice, and the payment function takes the lock and inserts.
--
-- The mark is written by the dashboard's checkbox, the v1 PATCH, the agent's
-- update tool (all through updateSupplierInvoiceHeader) and the supplier-level
-- flag, which carries it onto the supplier's open invoices.
--
-- What changes
--
-- Both sides now decide under the invoice row's lock, the one the payment
-- functions already take FOR UPDATE:
--
-- 1. guard_supplier_invoice_auto_debit: turning auto_debit on (false to true)
--    is refused while an open bank payment (the open statuses of
--    refuse_batch_item_for_invoice_in_payment, an executed order until its
--    debit is matched) or an open payment file (batch status 'created')
--    carries the invoice. A BEFORE UPDATE row trigger runs after the row is
--    locked, and each statement in it reads what has committed by then
--    (READ COMMITTED), so a payment function that held the lock first is
--    seen. SECURITY DEFINER, so a session's row security never hides a
--    payment from the check. It raises 23514 with the message
--    SI_AUTO_DEBIT_PAYMENT_UNDER_WAY and, as DETAIL, a JSON object naming the
--    payment (reason bank_payment with payment_order_id, or payment_file with
--    batch_id). Taking the mark off, or writing the value it already has,
--    never reaches the check.
-- 2. create_payment_orders and create_supplier_payment_batch: copied from
--    their newest definitions (20261010090000_payment_orders.sql and
--    20261213153217_change_supplier_in_one_transaction.sql), with one change
--    each: the eligibility recheck under the lock also refuses an invoice
--    marked auto_debit, as the existing code 'ineligible' with the reason
--    'auto_debit' (the reason the application's own eligibility check gives,
--    src/lib/payments/batch-eligibility.ts). Same signatures, same grants,
--    same answer shapes: the running code reads the refusal as it reads any
--    other ineligible invoice.
--
-- Nothing is booked and no row is changed by this migration. Existing rows:
-- the trigger fires only on a later change of the mark.
--
-- LOCKS: CREATE TRIGGER holds supplier_invoices against writes for a moment.
-- lock_timeout caps the wait for that lock at 5 s: past it the migration
-- fails and runs again, rather than queueing every invoice write behind a
-- long transaction.

SELECT set_config('lock_timeout', '5s', true);

-- 1. The mark -------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.guard_supplier_invoice_auto_debit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_order_id uuid;
  v_batch_id uuid;
BEGIN
  SELECT po.id INTO v_order_id
    FROM public.payment_orders po
   WHERE po.company_id = NEW.company_id
     AND po.supplier_invoice_id = NEW.id
     AND (po.status IN ('draft', 'approved', 'submitted', 'awaiting_signature',
                        'awaiting_second_signer', 'accepted')
          OR (po.status = 'executed' AND po.supplier_invoice_payment_id IS NULL))
   ORDER BY po.created_at DESC, po.id
   LIMIT 1;
  IF v_order_id IS NOT NULL THEN
    RAISE EXCEPTION 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY'
      USING ERRCODE = 'check_violation',
            DETAIL = jsonb_build_object('reason', 'bank_payment', 'payment_order_id', v_order_id,
                                        'supplier_invoice_id', NEW.id)::text,
            HINT = 'A bank payment carries the invoice: cancel it before marking the invoice as debited by the supplier.';
  END IF;

  SELECT b.id INTO v_batch_id
    FROM public.supplier_payment_batch_items i
    JOIN public.supplier_payment_batches b ON b.id = i.batch_id AND b.company_id = i.company_id
   WHERE i.company_id = NEW.company_id
     AND i.supplier_invoice_id = NEW.id
     AND b.status = 'created'
   ORDER BY b.created_at DESC, b.id
   LIMIT 1;
  IF v_batch_id IS NOT NULL THEN
    RAISE EXCEPTION 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY'
      USING ERRCODE = 'check_violation',
            DETAIL = jsonb_build_object('reason', 'payment_file', 'batch_id', v_batch_id,
                                        'supplier_invoice_id', NEW.id)::text,
            HINT = 'A payment file carries the invoice: cancel it before marking the invoice as debited by the supplier.';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_supplier_invoice_auto_debit() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.guard_supplier_invoice_auto_debit() IS
  'Refuses turning supplier_invoices.auto_debit on while an open bank payment or an open payment file carries the invoice (23514, message SI_AUTO_DEBIT_PAYMENT_UNDER_WAY, DETAIL a JSON object naming the payment). Runs under the invoice row lock the payment functions take, so the mark and a payment never both land.';

DROP TRIGGER IF EXISTS guard_supplier_invoice_auto_debit ON public.supplier_invoices;
CREATE TRIGGER guard_supplier_invoice_auto_debit
  BEFORE UPDATE OF auto_debit ON public.supplier_invoices
  FOR EACH ROW
  WHEN (NEW.auto_debit AND NOT OLD.auto_debit)
  EXECUTE FUNCTION public.guard_supplier_invoice_auto_debit();

-- 2. The payments ------------------------------------------------------------------

-- create_payment_orders: as 20261010090000_payment_orders.sql, plus auto_debit
-- in the eligibility recheck under the lock (step 5).
CREATE OR REPLACE FUNCTION public.create_payment_orders(
  p_company_id uuid,
  p_orders     jsonb,
  p_user_id    uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role      text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_actor         uuid := COALESCE(p_user_id, auth.uid());
  v_caller_role   text;
  v_ids           uuid[];
  v_new           jsonb;
  v_details       jsonb;
  v_created       jsonb;
  v_constraint    text;
BEGIN
  -- 1. Actor + tenant guard (same shape as create_supplier_payment_batch).
  --    Only the service role holds EXECUTE; the session branch stays as
  --    defence in depth.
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

  -- Never in a sandbox company. The service refuses first (isSandboxCompany
  -- in lib/payments/orders/prepare.ts); this holds for any caller too, since
  -- the sandbox teardown refuses on purpose to unwind a payment order.
  IF EXISTS (SELECT 1 FROM public.company_settings cs WHERE cs.company_id = p_company_id AND cs.is_sandbox) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'sandbox', 'details', 'bank payments are not available in a sandbox company');
  END IF;

  -- 2. Payload shape.
  IF jsonb_typeof(p_orders) IS DISTINCT FROM 'array' OR jsonb_array_length(p_orders) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'no orders');
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_orders) x
     WHERE x ->> 'supplier_invoice_id' IS NULL OR x ->> 'idempotency_key' IS NULL
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload',
                              'details', 'supplier_invoice_id and idempotency_key are required');
  END IF;
  IF (SELECT count(DISTINCT x ->> 'idempotency_key') FROM jsonb_array_elements(p_orders) x)
     <> jsonb_array_length(p_orders) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload',
                              'details', 'each order needs its own idempotency_key');
  END IF;

  -- 3. Lock the invoices in id order before reading anything another writer
  --    could change: concurrent creators (orders or file batches), a claim
  --    and an undone match all take these rows first, so they queue on the
  --    first shared row instead of deadlocking or racing past a check.
  PERFORM si.id
     FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id
      AND si.id IN (SELECT (x ->> 'supplier_invoice_id')::uuid FROM jsonb_array_elements(p_orders) x)
    ORDER BY si.id
    FOR UPDATE;

  -- 4. Replays: an existing idempotency_key returns its order, but only for
  --    the same invoice; a key reused for another invoice is a caller bug.
  SELECT jsonb_agg(jsonb_build_object('idempotency_key', po.idempotency_key, 'payment_order_id', po.id)) INTO v_details
    FROM jsonb_array_elements(p_orders) x
    JOIN public.payment_orders po
      ON po.company_id = p_company_id AND po.idempotency_key = x ->> 'idempotency_key'
   WHERE po.supplier_invoice_id IS DISTINCT FROM (x ->> 'supplier_invoice_id')::uuid;
  IF v_details IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'idempotency_mismatch', 'details', v_details);
  END IF;

  SELECT coalesce(jsonb_agg(x), '[]'::jsonb) INTO v_new
    FROM jsonb_array_elements(p_orders) x
   WHERE NOT EXISTS (
     SELECT 1 FROM public.payment_orders po
      WHERE po.company_id = p_company_id AND po.idempotency_key = x ->> 'idempotency_key'
   );

  IF jsonb_array_length(v_new) > 0 THEN
    SELECT array_agg(DISTINCT (x ->> 'supplier_invoice_id')::uuid) INTO v_ids
      FROM jsonb_array_elements(v_new) x;

    IF array_length(v_ids, 1) <> jsonb_array_length(v_new) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload',
                                'details', 'one order per supplier invoice');
    END IF;

    -- 5. Rechecks under the lock. The payable list matches
    --    PAYABLE_SUPPLIER_INVOICE_STATUSES (src/lib/payments/batch-eligibility.ts).
    SELECT jsonb_agg(jsonb_build_object('id', x.id, 'reason', 'not_found')) INTO v_details
      FROM unnest(v_ids) AS x(id)
     WHERE NOT EXISTS (
       SELECT 1 FROM public.supplier_invoices si WHERE si.id = x.id AND si.company_id = p_company_id
     );
    IF v_details IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ineligible', 'details', v_details);
    END IF;

    --    An invoice the supplier debits itself (auto_debit) is never paid
    --    here: read under the lock, so a mark that committed first is seen.
    SELECT jsonb_agg(jsonb_build_object(
             'id', si.id,
             'reason', CASE WHEN si.is_credit_note THEN 'credit_note'
                            WHEN si.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue') THEN 'not_payable'
                            ELSE 'auto_debit' END))
      INTO v_details
      FROM public.supplier_invoices si
     WHERE si.company_id = p_company_id
       AND si.id = ANY(v_ids)
       AND (si.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue') OR si.is_credit_note
            OR si.auto_debit);
    IF v_details IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ineligible', 'details', v_details);
    END IF;

    SELECT jsonb_agg(jsonb_build_object('id', si.id, 'invoice_currency', si.currency)) INTO v_details
      FROM jsonb_array_elements(v_new) x
      JOIN public.supplier_invoices si
        ON si.id = (x ->> 'supplier_invoice_id')::uuid AND si.company_id = p_company_id
     WHERE upper(coalesce(x ->> 'currency', 'SEK')) <> upper(coalesce(si.currency, 'SEK'));
    IF v_details IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'currency_mismatch', 'details', v_details);
    END IF;

    SELECT jsonb_agg(jsonb_build_object('id', si.id)) INTO v_details
      FROM jsonb_array_elements(v_new) x
      JOIN public.supplier_invoices si
        ON si.id = (x ->> 'supplier_invoice_id')::uuid AND si.company_id = p_company_id
     WHERE (x ->> 'amount')::numeric > si.remaining_amount + 0.005;
    IF v_details IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'amount_exceeds_remaining', 'details', v_details);
    END IF;

    -- An open file batch: the batch is still 'created' and the invoice is not
    -- paid (a batch never closes by itself; payment is what settles it).
    SELECT jsonb_agg(jsonb_build_object('id', i.supplier_invoice_id, 'batch_id', b.id)) INTO v_details
      FROM public.supplier_payment_batch_items i
      JOIN public.supplier_payment_batches b ON b.id = i.batch_id AND b.company_id = i.company_id
      JOIN public.supplier_invoices si ON si.id = i.supplier_invoice_id AND si.company_id = i.company_id
     WHERE i.company_id = p_company_id
       AND i.supplier_invoice_id = ANY(v_ids)
       AND b.status = 'created'
       AND si.status <> 'paid';
    IF v_details IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'in_payment_file', 'details', v_details);
    END IF;

    -- An order that covers the invoice: open, or executed and not matched.
    SELECT jsonb_agg(jsonb_build_object('id', po.supplier_invoice_id, 'payment_order_id', po.id)) INTO v_details
      FROM public.payment_orders po
     WHERE po.company_id = p_company_id
       AND po.supplier_invoice_id = ANY(v_ids)
       AND (po.status IN ('draft', 'approved', 'submitted', 'awaiting_signature',
                          'awaiting_second_signer', 'accepted')
            OR (po.status = 'executed' AND po.supplier_invoice_payment_id IS NULL));
    IF v_details IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'already_in_payment', 'details', v_details);
    END IF;

    -- The payee must be the account its source names.
    SELECT jsonb_agg(jsonb_build_object('id', r.supplier_invoice_id)) INTO v_details
      FROM jsonb_to_recordset(v_new) AS r(
        supplier_invoice_id uuid, payee_source text, payee_type text, payee_bankgiro text,
        payee_plusgiro text, payee_clearing text, payee_account text, payee_iban text)
     WHERE public.payment_order_payee_check(p_company_id, r.supplier_invoice_id, r.payee_source, r.payee_type,
                                            r.payee_bankgiro, r.payee_plusgiro, r.payee_clearing,
                                            r.payee_account, r.payee_iban) = 'mismatch';
    IF v_details IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'payee_mismatch', 'details', v_details);
    END IF;

    -- 6. Insert. Table CHECKs (payee fields, reference length, currency shape)
    --    and the composite FKs (cash account in the same company) still fire
    --    and abort the whole call. The one-open-order index is the last word
    --    on a race the locks above did not see (an order reopened by a writer
    --    that skipped the invoice lock): a clean refusal, not an error.
    BEGIN
      WITH inserted AS (
        INSERT INTO public.payment_orders (
          company_id, user_id, purpose, supplier_invoice_id, status,
          amount, currency, requested_execution_date, cash_account_id, debtor_snapshot,
          payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account,
          payee_iban, payee_bic, payee_name, payee_source, payee_check,
          reference_type, reference, idempotency_key)
        SELECT p_company_id, v_actor, 'supplier_invoice', r.supplier_invoice_id, 'draft',
               round(r.amount, 2), upper(coalesce(r.currency, 'SEK')), r.requested_execution_date,
               r.cash_account_id, r.debtor_snapshot,
               r.payee_type, r.payee_bankgiro, r.payee_plusgiro, r.payee_clearing, r.payee_account,
               r.payee_iban, r.payee_bic, r.payee_name, r.payee_source,
               public.payment_order_payee_check(p_company_id, r.supplier_invoice_id, r.payee_source, r.payee_type,
                                                r.payee_bankgiro, r.payee_plusgiro, r.payee_clearing,
                                                r.payee_account, r.payee_iban),
               r.reference_type, r.reference, r.idempotency_key
          FROM jsonb_to_recordset(v_new) AS r(
            supplier_invoice_id      uuid,
            amount                   numeric,
            currency                 text,
            requested_execution_date date,
            cash_account_id          uuid,
            debtor_snapshot          jsonb,
            payee_type               text,
            payee_bankgiro           text,
            payee_plusgiro           text,
            payee_clearing           text,
            payee_account            text,
            payee_iban               text,
            payee_bic                text,
            payee_name               text,
            payee_source             text,
            reference_type           text,
            reference                text,
            idempotency_key          text)
        RETURNING id
      )
      INSERT INTO public.payment_order_events (company_id, payment_order_id, event_type, to_status, actor_user_id)
      SELECT p_company_id, inserted.id, 'created', 'draft', v_actor FROM inserted;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'uq_payment_orders_open_per_supplier_invoice' THEN
        RETURN jsonb_build_object('ok', false, 'code', 'already_in_payment',
                                  'details', (SELECT jsonb_agg(jsonb_build_object('id', x)) FROM unnest(v_ids) AS x));
      END IF;
      RAISE;
    END;
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(po) ORDER BY po.created_at, po.id), '[]'::jsonb) INTO v_created
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id
     AND po.idempotency_key IN (SELECT x ->> 'idempotency_key' FROM jsonb_array_elements(p_orders) x);

  RETURN jsonb_build_object('ok', true, 'orders', v_created);
END;
$function$;

REVOKE ALL ON FUNCTION public.create_payment_orders(uuid, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_payment_orders(uuid, jsonb, uuid) TO service_role;

-- create_supplier_payment_batch: as 20261213153217_change_supplier_in_one_transaction.sql,
-- plus auto_debit in the eligibility recheck under the lock (step 4).

CREATE OR REPLACE FUNCTION public.create_supplier_payment_batch(
  p_company_id               uuid,
  p_batch_id                 uuid,
  p_format                   text,
  p_msg_id                   text,
  p_debtor_snapshot          jsonb,
  p_items                    jsonb,
  p_confirm_already_batched  boolean DEFAULT false,
  p_user_id                  uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role     text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_actor        uuid := COALESCE(p_user_id, auth.uid());
  v_caller_role  text;
  v_ids          uuid[];
  v_missing      jsonb;
  v_moved        jsonb;
  v_not_payable  jsonb;
  v_excessive    jsonb;
  v_already      jsonb;
  v_total        numeric;
  v_count        integer;
  v_batch        public.supplier_payment_batches%ROWTYPE;
BEGIN
  -- 1. Actor + tenant guard.
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    IF NOT public.caller_is_company_member(p_company_id) THEN
      RAISE EXCEPTION 'unauthorized: caller is not a member of company %', p_company_id
        USING ERRCODE = '42501';
    END IF;
    -- A JWT caller can never act as someone else: p_user_id is only for
    -- service-role paths, which authenticate the user application-side.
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

  -- 2. Payload shape.
  IF p_batch_id IS NULL OR p_msg_id IS NULL OR p_debtor_snapshot IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_failed', 'details', 'missing header fields');
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_failed', 'details', 'no items');
  END IF;
  IF p_format NOT IN ('pain001', 'bg_lb') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'create_failed', 'details', 'unsupported format');
  END IF;

  SELECT array_agg((x ->> 'supplier_invoice_id')::uuid)
    INTO v_ids
    FROM jsonb_array_elements(p_items) AS x;

  -- 3. Lock the invoices in id order. Two concurrent creates with overlapping
  --    invoice sets queue on the first shared row instead of deadlocking, and
  --    the loser proceeds only after the winner has committed or rolled back.
  PERFORM si.id
     FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id AND si.id = ANY(v_ids)
    ORDER BY si.id
    FOR UPDATE;

  -- 4. Defense-in-depth rechecks under the lock. TypeScript already evaluated
  --    every invoice; these close the "changed meanwhile" window. The payable
  --    status list must match PAYABLE_SUPPLIER_INVOICE_STATUSES in
  --    lib/payments/batch-eligibility.ts.
  SELECT jsonb_agg(jsonb_build_object('id', x.id, 'reason', 'not_found'))
    INTO v_missing
    FROM unnest(v_ids) AS x(id)
   WHERE NOT EXISTS (
     SELECT 1 FROM public.supplier_invoices si
      WHERE si.id = x.id AND si.company_id = p_company_id
   );
  IF v_missing IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ineligible', 'details', v_missing);
  END IF;

  -- The supplier each line's payee was worked out for (supplier_id): an
  -- invoice moved to another supplier since (Byt leverantör,
  -- change_supplier_invoice_supplier) is refused, so payment details prepared
  -- for the old supplier never reach a file. A line that names no supplier
  -- (code from before this check) is taken as before.
  SELECT jsonb_agg(jsonb_build_object('id', si.id, 'supplier_id', si.supplier_id))
    INTO v_moved
    FROM jsonb_array_elements(p_items) AS x
    JOIN public.supplier_invoices si
      ON si.id = (x ->> 'supplier_invoice_id')::uuid AND si.company_id = p_company_id
   WHERE x ? 'supplier_id'
     AND si.supplier_id IS DISTINCT FROM (x ->> 'supplier_id')::uuid;
  IF v_moved IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'supplier_changed', 'details', v_moved);
  END IF;

  -- An invoice the supplier debits itself (auto_debit) is never paid here:
  -- read under the lock, so a mark that committed first is seen.
  SELECT jsonb_agg(jsonb_build_object(
           'id', si.id,
           'reason', CASE WHEN si.is_credit_note THEN 'credit_note'
                          WHEN si.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue') THEN 'not_payable'
                          ELSE 'auto_debit' END))
    INTO v_not_payable
    FROM public.supplier_invoices si
   WHERE si.company_id = p_company_id
     AND si.id = ANY(v_ids)
     AND (si.status NOT IN ('registered', 'approved', 'partially_paid', 'overdue')
          OR si.is_credit_note
          OR si.auto_debit);
  IF v_not_payable IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ineligible', 'details', v_not_payable);
  END IF;

  SELECT jsonb_agg(jsonb_build_object('id', si.id))
    INTO v_excessive
    FROM jsonb_array_elements(p_items) AS x
    JOIN public.supplier_invoices si
      ON si.id = (x ->> 'supplier_invoice_id')::uuid AND si.company_id = p_company_id
   WHERE (x ->> 'amount')::numeric > si.remaining_amount + 0.005;
  IF v_excessive IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'amount_exceeds_remaining', 'details', v_excessive);
  END IF;

  -- 5. The recheck #1503 asks for: active batches, inside the transaction,
  --    after the lock. A creator that waited on step 3 sees the winner's
  --    committed items here (READ COMMITTED: each statement in a VOLATILE
  --    function takes a fresh snapshot).
  IF NOT COALESCE(p_confirm_already_batched, false) THEN
    SELECT jsonb_agg(jsonb_build_object('id', i.supplier_invoice_id, 'batch_id', b.id))
      INTO v_already
      FROM public.supplier_payment_batch_items i
      JOIN public.supplier_payment_batches b
        ON b.id = i.batch_id AND b.company_id = i.company_id
     WHERE i.company_id = p_company_id
       AND b.status = 'created'
       AND i.supplier_invoice_id = ANY(v_ids);
    IF v_already IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'already_batched', 'details', v_already);
    END IF;
  END IF;

  -- 6. Header + items in this one transaction. Totals come from the items so
  --    header and rows can never disagree; the table CHECKs (amount > 0,
  --    total_amount > 0, item_count > 0, payee_fields_match) and the
  --    uniqueness / composite company FKs still fire and abort the whole call.
  SELECT round(sum((x ->> 'amount')::numeric), 2), count(*)
    INTO v_total, v_count
    FROM jsonb_array_elements(p_items) AS x;

  INSERT INTO public.supplier_payment_batches
    (id, company_id, user_id, format, status, currency, total_amount, item_count, msg_id, debtor_snapshot)
  VALUES
    (p_batch_id, p_company_id, v_actor, p_format, 'created', 'SEK', v_total, v_count, p_msg_id, p_debtor_snapshot)
  RETURNING * INTO v_batch;

  INSERT INTO public.supplier_payment_batch_items
    (batch_id, company_id, supplier_invoice_id, amount, payment_date, payee_type,
     payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_name, payee_city,
     reference_type, reference)
  SELECT p_batch_id, p_company_id, r.supplier_invoice_id, r.amount, r.payment_date, r.payee_type,
         r.payee_bankgiro, r.payee_plusgiro, r.payee_clearing, r.payee_account, r.payee_name, r.payee_city,
         r.reference_type, r.reference
    FROM jsonb_to_recordset(p_items) AS r(
      supplier_invoice_id uuid,
      amount              numeric,
      payment_date        date,
      payee_type          text,
      payee_bankgiro      text,
      payee_plusgiro      text,
      payee_clearing      text,
      payee_account       text,
      payee_name          text,
      payee_city          text,
      reference_type      text,
      reference           text
    );

  RETURN jsonb_build_object('ok', true, 'batch', to_jsonb(v_batch));
END;
$function$;

REVOKE ALL ON FUNCTION public.create_supplier_payment_batch(uuid, uuid, text, text, jsonb, jsonb, boolean, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_supplier_payment_batch(uuid, uuid, text, text, jsonb, jsonb, boolean, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
