-- pg-test: covered-by tests/pg/payment-orders-manual.pg.test.ts
-- A payment a person enters by hand: no supplier invoice, no salary run, no
-- skattekonto charge behind it. A loan from a shareholder paid back by an
-- agreement, a dividend paid out, an expense claim already booked as a debt:
-- money that leaves to settle something the books already hold.
--
-- payment_orders.purpose held 'supplier_invoice', 'skattekonto' and 'salary'
-- (20261027100000). A manual order names its payee, its message and the
-- account its debit is booked against (counter_account), all chosen by the
-- person. The payee is nobody's card and no invoice states it, so it is
-- checked like a supplier's new account: 'new' until a manual payment to the
-- same account and name has been executed, and a person confirms a new
-- account one order at a time when they approve it
-- (lib/payments/orders/lifecycle.ts). An account a person rejected for a
-- supplier is refused outright.
-- This migration:
--   1. widens purpose with 'manual' and payee_source with 'manual';
--   2. adds counter_account, the BAS account the debit is booked against,
--      set for a manual order only and never changed;
--   3. pins what a manual order is: no supplier invoice, a Swedish bankgiro,
--      plusgiro or bank account, a message, SEK, and a balance-sheet
--      counter account (class 1 or 2: the payment settles a debt or a claim
--      in the books, so it carries no VAT of its own);
--   4. adds create_manual_payment_order(), the one way to create one, with
--      the guards of create_skattekonto_payment_order (actor, write role,
--      sandbox, idempotent replay) and its 'created' event; payee_check and
--      the refusal of a rejected account are decided here, never taken
--      from the caller.
--
-- release_payment_order() already sends every order whose purpose is not
-- 'supplier_invoice' back to approved, and the claim's invoice re-check
-- passes an order without an invoice untouched, so neither changes. Nothing
-- here books: the service books the debit against counter_account once it
-- is linked to the order (lib/payments/orders/manual-booking.ts).
--
-- Existing rows are all of the earlier purposes, which every new CHECK
-- accepts: each is added NOT VALID and validated in the same migration.

-- ---------------------------------------------------------------------------
-- 1. Purpose and payee source
-- ---------------------------------------------------------------------------
ALTER TABLE public.payment_orders
  DROP CONSTRAINT IF EXISTS payment_orders_purpose_check;
ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_purpose_check
  CHECK (purpose IN ('supplier_invoice', 'skattekonto', 'salary', 'manual')) NOT VALID;
ALTER TABLE public.payment_orders
  VALIDATE CONSTRAINT payment_orders_purpose_check;

ALTER TABLE public.payment_orders
  DROP CONSTRAINT IF EXISTS payment_orders_payee_source_check;
ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_payee_source_check
  CHECK (payee_source IN ('invoice', 'supplier', 'skatteverket', 'employee', 'manual')) NOT VALID;
ALTER TABLE public.payment_orders
  VALIDATE CONSTRAINT payment_orders_payee_source_check;

-- ---------------------------------------------------------------------------
-- 2. The account the debit is booked against
-- ---------------------------------------------------------------------------
ALTER TABLE public.payment_orders
  ADD COLUMN IF NOT EXISTS counter_account text;

COMMENT ON COLUMN public.payment_orders.counter_account IS
  'A manual payment (purpose manual): the BAS account its debit is booked against, chosen by the person who made it. Null for every other purpose. Never changes.';

-- ---------------------------------------------------------------------------
-- 3. What a manual order is
-- ---------------------------------------------------------------------------
-- The clearing and account are digits only, as for a salary payment; a giro
-- number is its digits. Every column read here is NOT NULL except the ones
-- tested with IS NULL or coalesced, so the CASE is never NULL: a NULL would
-- pass a CHECK.
ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_manual_instruction CHECK (
    CASE WHEN purpose = 'manual' THEN
      supplier_invoice_id IS NULL
      AND payee_source = 'manual'
      AND (
        (payee_type = 'bankgiro' AND coalesce(payee_bankgiro, '') ~ '^[0-9]{7,8}$')
        OR (payee_type = 'plusgiro' AND coalesce(payee_plusgiro, '') ~ '^[0-9]{2,8}$')
        OR (payee_type = 'bank_account'
            AND coalesce(payee_clearing, '') ~ '^[0-9]{4,5}$'
            AND coalesce(payee_account, '') ~ '^[0-9]{1,17}$')
      )
      AND reference_type = 'message'
      AND currency = 'SEK'
      AND coalesce(counter_account, '') ~ '^[12][0-9]{3}$'
    ELSE payee_source <> 'manual' AND counter_account IS NULL
    END
  ) NOT VALID;
ALTER TABLE public.payment_orders
  VALIDATE CONSTRAINT payment_orders_manual_instruction;

-- counter_account is what the person attested with the rest of the
-- instruction: it never changes, in any status. The lifecycle trigger
-- (20261010090000) freezes the other instruction columns once the order
-- leaves draft; a manual order has no edit path even as a draft, so this one
-- is frozen from the start.
CREATE OR REPLACE FUNCTION public.freeze_payment_order_counter_account()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.counter_account IS DISTINCT FROM OLD.counter_account THEN
    RAISE EXCEPTION 'payment_orders: counter_account never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.freeze_payment_order_counter_account() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER freeze_payment_order_counter_account
  BEFORE UPDATE OF counter_account ON public.payment_orders
  FOR EACH ROW EXECUTE FUNCTION public.freeze_payment_order_counter_account();

-- ---------------------------------------------------------------------------
-- 4. create_manual_payment_order(): the one way to create one
-- ---------------------------------------------------------------------------
-- The caller names the account the money leaves from (with its debtor
-- snapshot, as every create takes it), the amount, the execution date, the
-- payee (type, its number, its name), the message, the counter account and
-- an idempotency key. The service validates the payee's numbers (Luhn, the
-- clearing ranges) before it calls; the shapes are checked again here and by
-- the CHECK above. The counter account must be an active account in the
-- company's own chart, and none of the company's bank accounts: a transfer
-- between the company's own accounts is not a payment to someone. The
-- accounts another flow owns (the ledgers' control accounts, moms, the
-- skattekonto) are refused by the service, which alone calls this
-- (lib/payments/orders/manual-counter-account.ts).
--
-- An account whose latest decision for any supplier is 'rejected' is
-- refused. payee_check is 'known' when an executed manual payment of the
-- company already went to the same account under the same payee name, 'new'
-- otherwise: approval then needs a person's confirmation of the account,
-- order by order.
--
-- Returns {ok: true, order} or {ok: false, code, details} with code one of:
-- sandbox, invalid_payload, idempotency_mismatch, counter_account_invalid,
-- payee_rejected.
CREATE OR REPLACE FUNCTION public.create_manual_payment_order(
  p_company_id               uuid,
  p_cash_account_id          uuid,
  p_debtor_snapshot          jsonb,
  p_amount                   numeric,
  p_requested_execution_date date,
  p_payee_type               text,
  p_payee_bankgiro           text,
  p_payee_plusgiro           text,
  p_payee_clearing           text,
  p_payee_account            text,
  p_payee_name               text,
  p_reference                text,
  p_counter_account          text,
  p_idempotency_key          text,
  p_user_id                  uuid DEFAULT NULL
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
  v_existing    public.payment_orders%ROWTYPE;
  v_order       public.payment_orders%ROWTYPE;
  v_bankgiro    text := CASE WHEN p_payee_type = 'bankgiro' THEN btrim(coalesce(p_payee_bankgiro, '')) END;
  v_plusgiro    text := CASE WHEN p_payee_type = 'plusgiro' THEN btrim(coalesce(p_payee_plusgiro, '')) END;
  v_clearing    text := CASE WHEN p_payee_type = 'bank_account' THEN btrim(coalesce(p_payee_clearing, '')) END;
  v_account     text := CASE WHEN p_payee_type = 'bank_account' THEN btrim(coalesce(p_payee_account, '')) END;
  v_name        text := btrim(coalesce(p_payee_name, ''));
  v_reference   text := btrim(coalesce(p_reference, ''));
  v_check       text;
BEGIN
  -- 1. Actor + tenant guard (the shape of create_skattekonto_payment_order).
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

  -- Never in a sandbox company: the service refuses first
  -- (lib/payments/orders/prepare-manual.ts), and the sandbox teardown
  -- refuses on purpose to unwind a payment order.
  IF EXISTS (SELECT 1 FROM public.company_settings cs WHERE cs.company_id = p_company_id AND cs.is_sandbox) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'sandbox', 'details', 'bank payments are not available in a sandbox company');
  END IF;

  -- 2. Payload. The table's CHECKs hold the rest (the debtor's account in
  --    the same company through the composite FK).
  IF p_idempotency_key IS NULL OR length(p_idempotency_key) NOT BETWEEN 1 AND 200
     OR p_cash_account_id IS NULL
     OR p_requested_execution_date IS NULL
     OR jsonb_typeof(p_debtor_snapshot) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload',
                              'details', 'cash account, debtor, execution date and idempotency_key are required');
  END IF;
  IF p_amount IS NULL OR round(p_amount, 2) <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'the amount must be above zero');
  END IF;
  IF p_payee_type IS NULL OR p_payee_type NOT IN ('bankgiro', 'plusgiro', 'bank_account')
     OR (p_payee_type = 'bankgiro' AND v_bankgiro !~ '^[0-9]{7,8}$')
     OR (p_payee_type = 'plusgiro' AND v_plusgiro !~ '^[0-9]{2,8}$')
     OR (p_payee_type = 'bank_account' AND (v_clearing !~ '^[0-9]{4,5}$' OR v_account !~ '^[0-9]{1,17}$')) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'the payee is a bankgiro, a plusgiro or a clearing and account number, digits only');
  END IF;
  IF length(v_name) NOT BETWEEN 1 AND 70 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'the payee name is 1 to 70 characters');
  END IF;
  IF length(v_reference) NOT BETWEEN 1 AND 25 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'the message is 1 to 25 characters');
  END IF;

  -- 3. Replays: an existing idempotency_key returns its order, but only a
  --    manual order; a key used for another payment is a caller bug.
  SELECT * INTO v_existing
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.purpose IS DISTINCT FROM 'manual' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'idempotency_mismatch',
                                'details', jsonb_build_object('idempotency_key', p_idempotency_key,
                                                              'payment_order_id', v_existing.id));
    END IF;
    RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_existing));
  END IF;

  -- 4. The counter account: a balance-sheet account active in the company's
  --    own chart, and no bank account of the company's.
  IF p_counter_account IS NULL OR p_counter_account !~ '^[12][0-9]{3}$'
     OR NOT EXISTS (SELECT 1 FROM public.chart_of_accounts ca
                     WHERE ca.company_id = p_company_id
                       AND ca.account_number = p_counter_account
                       AND ca.is_active)
     OR EXISTS (SELECT 1 FROM public.cash_accounts c
                 WHERE c.company_id = p_company_id
                   AND c.ledger_account = p_counter_account) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'counter_account_invalid',
                              'details', jsonb_build_object('counter_account', p_counter_account));
  END IF;

  -- 5. An account a person rejected for a supplier (the latest decision per
  --    supplier, supplier_payee_confirmations) holds every supplier payment
  --    to it; a manual payment is no way around that hold.
  IF EXISTS (
      SELECT 1
        FROM (SELECT DISTINCT ON (spc.supplier_id) spc.decision
                FROM public.supplier_payee_confirmations spc
               WHERE spc.company_id = p_company_id
                 AND spc.payee_key = public.payment_order_payee_key(p_payee_type, v_bankgiro, v_plusgiro, v_clearing, v_account, NULL)
               ORDER BY spc.supplier_id, spc.decided_at DESC, spc.created_at DESC) latest
       WHERE latest.decision = 'rejected') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'payee_rejected', 'details', 'a person rejected this account for a supplier');
  END IF;

  -- 6. How well the account is known: paid before, under the same payee
  --    name, by a manual payment the bank executed; else new.
  v_check := CASE WHEN EXISTS (
      SELECT 1 FROM public.payment_orders prior
       WHERE prior.company_id = p_company_id
         AND prior.purpose = 'manual'
         AND prior.status = 'executed'
         AND prior.payee_type = p_payee_type
         AND prior.payee_bankgiro IS NOT DISTINCT FROM v_bankgiro
         AND prior.payee_plusgiro IS NOT DISTINCT FROM v_plusgiro
         AND prior.payee_clearing IS NOT DISTINCT FROM v_clearing
         AND prior.payee_account IS NOT DISTINCT FROM v_account
         AND lower(prior.payee_name) = lower(v_name))
    THEN 'known' ELSE 'new' END;

  -- 7. Insert, with its event. A replay that raced this one past step 3 ends
  --    in the order it created, not an error.
  BEGIN
    INSERT INTO public.payment_orders (
      company_id, user_id, purpose, supplier_invoice_id, status,
      amount, currency, requested_execution_date, cash_account_id, debtor_snapshot,
      payee_type, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account,
      payee_name, payee_source, payee_check,
      reference_type, reference, counter_account, idempotency_key)
    VALUES (
      p_company_id, v_actor, 'manual', NULL, 'draft',
      round(p_amount, 2), 'SEK', p_requested_execution_date, p_cash_account_id, p_debtor_snapshot,
      p_payee_type, v_bankgiro, v_plusgiro, v_clearing, v_account,
      v_name, 'manual', v_check,
      'message', v_reference, p_counter_account, p_idempotency_key)
    RETURNING * INTO v_order;

    INSERT INTO public.payment_order_events (company_id, payment_order_id, event_type, to_status, actor_user_id, detail)
    VALUES (p_company_id, v_order.id, 'created', 'draft', v_actor,
            jsonb_build_object('purpose', 'manual', 'counter_account', p_counter_account));
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_existing
      FROM public.payment_orders po
     WHERE po.company_id = p_company_id AND po.idempotency_key = p_idempotency_key;
    IF FOUND AND v_existing.purpose = 'manual' THEN
      RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_existing));
    END IF;
    RAISE;
  END;

  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_order));
END;
$function$;

REVOKE ALL ON FUNCTION public.create_manual_payment_order(uuid, uuid, jsonb, numeric, date, text, text, text, text, text, text, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_manual_payment_order(uuid, uuid, jsonb, numeric, date, text, text, text, text, text, text, text, text, text, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
