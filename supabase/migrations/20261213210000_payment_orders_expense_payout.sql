-- pg-test: covered-by tests/pg/payment-orders-expense-payout.pg.test.ts
-- Paying utlägg through the bank: one payment of the claims a person picks,
-- to the account on the employee card, approved and signed with BankID like
-- every other payment, and the claims booked as paid when the bank's debit
-- arrives.
--
-- Until now a repaid utlägg took three steps: the transfer typed into the
-- online bank (or Ny betalning, purpose manual), the payout booked under
-- Utlägg, and the bank row matched to it. This migration adds the payment
-- itself, holding the claims it pays from the draft until the bank has paid:
--   1. widens purpose with 'expense_payout';
--   2. lets an expense_payout order carry the employee it pays and the payee
--      source 'employee' (until now a salary order's alone), and pins what
--      such an order is: no invoice and no salary run, a domestic account
--      (clearing + account, digits only), a message, SEK, no counter account;
--   3. freezes what an expense_payout order pays from the insert on, draft
--      included, as a salary order's is: the claims are the only source;
--   4. adds payment_order_expense_claims, the claims each order pays;
--   5. holds a claim while an order that pays it is live (from the draft
--      until the bank has paid, and an executed order until its debit is
--      booked): it is not deleted and its amount, person and liability
--      account do not change (expense_claim_bank_payment_hold), it is not put
--      on a payslip (salary_line_items_bank_payment_hold), and no other
--      payout books it (create_expense_payout_batch, step 7). A cancelled,
--      rejected or failed order lets it go;
--   6. adds create_expense_payout_payment_order(), the one way to create one;
--   7. restates create_expense_payout_batch (newest copy:
--      20261018210500_create_expense_payout_batch_business_events) with the
--      hold: a claim in a live bank payment is booked only against a bank row,
--      the payment's own debit once it is linked to one, only after the bank
--      took the payment, and only together with the payment's other claims. The service books that debit through the same
--      function (lib/expenses/bank-payment-debit.ts), so the claims
--      are paid, the verifikat posted and the row linked in one transaction.
--
-- claim_payment_orders_for_signing, rebatch_payment_orders_for_signing and
-- release_payment_order stay as they are: their invoice re-checks join
-- supplier_invoices, so an order without one passes them, and
-- release_payment_order sends every order whose purpose is not
-- supplier_invoice back to approved (20261016180000).
--
-- Existing rows are all of the earlier purposes, which every new CHECK
-- accepts: each is added NOT VALID and validated in the same migration.

-- ---------------------------------------------------------------------------
-- 1. Purpose
-- ---------------------------------------------------------------------------
ALTER TABLE public.payment_orders
  DROP CONSTRAINT IF EXISTS payment_orders_purpose_check;
ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_purpose_check
  CHECK (purpose IN ('supplier_invoice', 'skattekonto', 'salary', 'manual', 'expense_payout')) NOT VALID;
ALTER TABLE public.payment_orders
  VALIDATE CONSTRAINT payment_orders_purpose_check;

-- ---------------------------------------------------------------------------
-- 2. What an expense_payout order is
-- ---------------------------------------------------------------------------
-- The salary CHECK (20261027100000) kept the employee and the payee source
-- employee to salary orders; an expense_payout order pays an employee too.
-- Every column read here is NOT NULL except the ones tested with IS NULL or
-- coalesced, so each CASE is never NULL: a NULL would pass a CHECK.
ALTER TABLE public.payment_orders
  DROP CONSTRAINT IF EXISTS payment_orders_salary_instruction;
ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_salary_instruction CHECK (
    CASE WHEN purpose = 'salary' THEN
      supplier_invoice_id IS NULL
      AND salary_run_id IS NOT NULL
      AND employee_id IS NOT NULL
      AND payee_type = 'bank_account'
      AND coalesce(payee_clearing, '') ~ '^[0-9]{4,5}$'
      AND coalesce(payee_account, '') ~ '^[0-9]{1,17}$'
      AND payee_source = 'employee'
      AND reference_type = 'message'
      AND currency = 'SEK'
    WHEN purpose = 'expense_payout' THEN
      salary_run_id IS NULL
    ELSE salary_run_id IS NULL AND employee_id IS NULL AND payee_source <> 'employee'
    END
  ) NOT VALID;
ALTER TABLE public.payment_orders
  VALIDATE CONSTRAINT payment_orders_salary_instruction;

ALTER TABLE public.payment_orders
  ADD CONSTRAINT payment_orders_expense_payout_instruction CHECK (
    CASE WHEN purpose = 'expense_payout' THEN
      supplier_invoice_id IS NULL
      AND salary_run_id IS NULL
      AND employee_id IS NOT NULL
      AND payee_type = 'bank_account'
      AND coalesce(payee_clearing, '') ~ '^[0-9]{4,5}$'
      AND coalesce(payee_account, '') ~ '^[0-9]{1,17}$'
      AND payee_source = 'employee'
      AND reference_type = 'message'
      AND currency = 'SEK'
      AND counter_account IS NULL
    ELSE true
    END
  ) NOT VALID;
ALTER TABLE public.payment_orders
  VALIDATE CONSTRAINT payment_orders_expense_payout_instruction;

-- ---------------------------------------------------------------------------
-- 3. What an expense_payout order pays never changes
-- ---------------------------------------------------------------------------
-- The employee is frozen for every purpose already
-- (freeze_salary_payment_order). The amount is the claims' total and the
-- account the employee card's: an edited draft would pay something no claim
-- says, so the rest is frozen from the insert on. The day may still move to a
-- banking day (approval and signing do that).
CREATE OR REPLACE FUNCTION public.freeze_expense_payout_payment_order()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF OLD.purpose = 'expense_payout' AND (
       NEW.purpose IS DISTINCT FROM OLD.purpose
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.payee_type IS DISTINCT FROM OLD.payee_type
       OR NEW.payee_clearing IS DISTINCT FROM OLD.payee_clearing
       OR NEW.payee_account IS DISTINCT FROM OLD.payee_account
       OR NEW.payee_name IS DISTINCT FROM OLD.payee_name
       OR NEW.payee_source IS DISTINCT FROM OLD.payee_source
       OR NEW.reference_type IS DISTINCT FROM OLD.reference_type
       OR NEW.reference IS DISTINCT FROM OLD.reference) THEN
    RAISE EXCEPTION 'payment_orders: an utlägg payment pays what its claims hold; prepare a new one instead of editing it'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.freeze_expense_payout_payment_order() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER freeze_expense_payout_payment_order
  BEFORE UPDATE ON public.payment_orders
  FOR EACH ROW EXECUTE FUNCTION public.freeze_expense_payout_payment_order();

-- ---------------------------------------------------------------------------
-- 4. The claims an order pays
-- ---------------------------------------------------------------------------
-- Written only by create_expense_payout_payment_order, never changed. Both
-- links are composite FKs within the company. A claim deleted after its
-- payment was cancelled takes its link with it; a live payment's claim is
-- never deleted (step 5). The id is the one-column key the full archive
-- export pages by (lib/reports/full-archive-export.ts).
CREATE TABLE public.payment_order_expense_claims (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_order_id uuid NOT NULL,
  expense_claim_id uuid NOT NULL,
  company_id       uuid NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_order_expense_claims_order_claim_key UNIQUE (payment_order_id, expense_claim_id),
  CONSTRAINT fk_payment_order_expense_claims_order
    FOREIGN KEY (payment_order_id, company_id)
    REFERENCES public.payment_orders (id, company_id) ON DELETE CASCADE,
  CONSTRAINT fk_payment_order_expense_claims_claim
    FOREIGN KEY (expense_claim_id, company_id)
    REFERENCES public.expense_claims (id, company_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.payment_order_expense_claims IS
  'The expense claims (utlägg) a payment order with purpose expense_payout pays. Written once by create_expense_payout_payment_order; a live order holds its claims (20261213210000).';

CREATE INDEX idx_payment_order_expense_claims_company_claim
  ON public.payment_order_expense_claims (company_id, expense_claim_id);

ALTER TABLE public.payment_order_expense_claims ENABLE ROW LEVEL SECURITY;

CREATE POLICY "view own-company payment_order_expense_claims"
  ON public.payment_order_expense_claims FOR SELECT
  USING (company_id IN (SELECT public.user_company_ids()));
-- No INSERT, UPDATE or DELETE policies: what a payment pays is written by the
-- service-role function alone, like the payment itself.

REVOKE ALL ON TABLE public.payment_order_expense_claims FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.payment_order_expense_claims FROM authenticated;
GRANT SELECT ON TABLE public.payment_order_expense_claims TO authenticated;
GRANT ALL ON TABLE public.payment_order_expense_claims TO service_role;

-- ---------------------------------------------------------------------------
-- 5. A claim in a live bank payment is held
-- ---------------------------------------------------------------------------
-- Live: from the draft until the bank has executed it, and an executed
-- payment until its debit is booked. The money has left by then, and the
-- claims are booked paid against that debit (step 7). A debit booked any
-- other way (by hand, by a rule) lets them go, so no claim is held for good.
-- The one definition: the app reads it through expense_claim_bank_payments.
CREATE OR REPLACE FUNCTION public.expense_payout_holds_claims(p_status text, p_matched_transaction_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT p_status IN ('draft', 'approved', 'submitted', 'awaiting_signature',
                      'awaiting_second_signer', 'accepted')
      OR (p_status = 'executed'
          AND (p_matched_transaction_id IS NULL
               OR NOT public.is_transaction_booked(p_matched_transaction_id)))
$$;

REVOKE ALL ON FUNCTION public.expense_payout_holds_claims(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expense_payout_holds_claims(text, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.expense_claim_live_bank_payment(p_company_id uuid, p_claim_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT po.id
    FROM public.payment_order_expense_claims poec
    JOIN public.payment_orders po
      ON po.id = poec.payment_order_id AND po.company_id = poec.company_id
   WHERE poec.company_id = p_company_id
     AND poec.expense_claim_id = p_claim_id
     AND po.purpose = 'expense_payout'
     AND public.expense_payout_holds_claims(po.status, po.matched_transaction_id)
   ORDER BY po.created_at DESC
   LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.expense_claim_live_bank_payment(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- The live payments of the given claims, as the app lists them (the Utlägg
-- page, Att göra, the claim picker): each with the claims it pays.
-- SECURITY INVOKER: a session sees only its own company's rows.
CREATE OR REPLACE FUNCTION public.expense_claim_bank_payments(p_company_id uuid, p_claim_ids uuid[])
RETURNS TABLE (
  expense_claim_id         uuid,
  payment_order_id         uuid,
  status                   text,
  requested_execution_date date,
  matched_transaction_id   uuid,
  claim_ids                uuid[]
)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT poec.expense_claim_id, po.id, po.status, po.requested_execution_date, po.matched_transaction_id,
         ARRAY(SELECT o.expense_claim_id
                 FROM public.payment_order_expense_claims o
                WHERE o.payment_order_id = po.id AND o.company_id = po.company_id
                ORDER BY o.expense_claim_id)
    FROM public.payment_order_expense_claims poec
    JOIN public.payment_orders po
      ON po.id = poec.payment_order_id AND po.company_id = poec.company_id
   WHERE poec.company_id = p_company_id
     AND poec.expense_claim_id = ANY(p_claim_ids)
     AND po.purpose = 'expense_payout'
     AND public.expense_payout_holds_claims(po.status, po.matched_transaction_id)
$$;

REVOKE ALL ON FUNCTION public.expense_claim_bank_payments(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expense_claim_bank_payments(uuid, uuid[]) TO authenticated, service_role;

-- The claim itself: not deleted, and what it is owed, to whom and on which
-- account does not change while a payment pays it. Its status may: the
-- payout that books it paid (step 7) and the undo of that payout write it.
-- SECURITY DEFINER: a member's session deletes claims and may not read every
-- payment order column the check needs.
CREATE OR REPLACE FUNCTION public.expense_claim_bank_payment_hold()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_order uuid;
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.amount_sek IS NOT DISTINCT FROM OLD.amount_sek
     AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
     AND NEW.liability_account IS NOT DISTINCT FROM OLD.liability_account
     AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id THEN
    RETURN NEW;
  END IF;
  v_order := public.expense_claim_live_bank_payment(OLD.company_id, OLD.id);
  IF v_order IS NOT NULL THEN
    RAISE EXCEPTION 'expense claim % is paid by bank payment %', OLD.id, v_order
      USING ERRCODE = 'check_violation',
            HINT = 'expense_claim_in_bank_payment';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_claim_bank_payment_hold() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_claim_bank_payment_hold
  BEFORE UPDATE OR DELETE ON public.expense_claims
  FOR EACH ROW EXECUTE FUNCTION public.expense_claim_bank_payment_hold();

-- A payslip line: the salary would pay the claim a second time. The claim
-- row is locked first, so a payment being created for it right now is either
-- seen here or sees this line (create_expense_payout_payment_order locks the
-- same rows). SECURITY DEFINER: the lock needs a write grant the session may
-- not hold.
CREATE OR REPLACE FUNCTION public.salary_line_items_bank_payment_hold()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_order uuid;
BEGIN
  IF NEW.source_expense_claim_id IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.source_expense_claim_id IS NOT DISTINCT FROM OLD.source_expense_claim_id) THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM public.expense_claims ec
   WHERE ec.id = NEW.source_expense_claim_id AND ec.company_id = NEW.company_id
   FOR UPDATE;
  v_order := public.expense_claim_live_bank_payment(NEW.company_id, NEW.source_expense_claim_id);
  IF v_order IS NOT NULL THEN
    RAISE EXCEPTION 'expense claim % is paid by bank payment %', NEW.source_expense_claim_id, v_order
      USING ERRCODE = 'check_violation',
            HINT = 'expense_claim_in_bank_payment';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.salary_line_items_bank_payment_hold() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER salary_line_items_bank_payment_hold
  BEFORE INSERT OR UPDATE OF source_expense_claim_id ON public.salary_line_items
  FOR EACH ROW EXECUTE FUNCTION public.salary_line_items_bank_payment_hold();

-- ---------------------------------------------------------------------------
-- 6. create_expense_payout_payment_order(): the one way to create one
-- ---------------------------------------------------------------------------
-- The caller names the claims, the account the money leaves from (with its
-- debtor snapshot, as every create takes it), the day, the message the
-- employee sees and an idempotency key. What is paid is read here: the
-- claims' total, to the clearing and account on the employee card. Every
-- claim must be registered, one employee's (an owner without an employee card
-- is paid another way) on one liability account, on no payslip line and in no
-- other live payment.
-- payee_check is 'known' when an executed salary or utlägg payment already
-- went to that employee's account, 'unchecked' otherwise: an employee account
-- is the employer's own record, with no invoice to compare it with (the
-- salary payment's rule).
--
-- Returns {ok: true, order} or {ok: false, code, details} with code one of:
-- sandbox, invalid_payload, idempotency_mismatch, claims_not_found,
-- claim_not_registered, not_an_employee, mixed_claimants, mixed_liability,
-- on_payslip, already_in_payment, employee_bank_missing.
CREATE OR REPLACE FUNCTION public.create_expense_payout_payment_order(
  p_company_id               uuid,
  p_claim_ids                uuid[],
  p_cash_account_id          uuid,
  p_debtor_snapshot          jsonb,
  p_requested_execution_date date,
  p_reference                text,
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
  v_ids         uuid[];
  v_claim       record;
  v_count       integer := 0;
  v_employee_id uuid;
  v_liability   text;
  v_total       numeric(15,2) := 0;
  v_held        uuid;
  v_clearing    text;
  v_account     text;
  v_name        text;
  v_reference   text := btrim(coalesce(p_reference, ''));
  v_check       text;
BEGIN
  -- 1. Actor + tenant guard (the shape of create_manual_payment_order). Only
  --    the service role holds EXECUTE; the session branch stays as defence
  --    in depth.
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

  -- Never in a sandbox company: the service refuses first, and the sandbox
  -- teardown refuses on purpose to unwind a payment order.
  IF EXISTS (SELECT 1 FROM public.company_settings cs WHERE cs.company_id = p_company_id AND cs.is_sandbox) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'sandbox', 'details', 'bank payments are not available in a sandbox company');
  END IF;

  -- 2. Payload. The table's CHECKs hold the rest (the debtor's account in
  --    the same company through the composite FK).
  SELECT ARRAY(SELECT DISTINCT unnest(p_claim_ids)) INTO v_ids;
  IF p_idempotency_key IS NULL OR length(p_idempotency_key) NOT BETWEEN 1 AND 200
     OR p_cash_account_id IS NULL
     OR p_requested_execution_date IS NULL
     OR jsonb_typeof(p_debtor_snapshot) IS DISTINCT FROM 'object'
     OR v_ids IS NULL OR cardinality(v_ids) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload',
                              'details', 'claims, cash account, debtor, execution date and idempotency_key are required');
  END IF;
  IF length(v_reference) NOT BETWEEN 1 AND 25 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'the message is 1 to 25 characters');
  END IF;

  -- 3. Replays: an existing idempotency_key returns its order, but only an
  --    expense_payout order; a key used for another payment is a caller bug.
  SELECT * INTO v_existing
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.purpose IS DISTINCT FROM 'expense_payout' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'idempotency_mismatch',
                                'details', jsonb_build_object('idempotency_key', p_idempotency_key,
                                                              'payment_order_id', v_existing.id));
    END IF;
    RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_existing));
  END IF;

  -- 4. The claims, locked: a payout, a payslip line or another payment for
  --    any of them queues here and then sees this one.
  FOR v_claim IN
    SELECT ec.id, ec.status, ec.employee_id, ec.liability_account, ec.amount_sek
      FROM public.expense_claims ec
     WHERE ec.id = ANY(v_ids)
       AND ec.company_id = p_company_id
     ORDER BY ec.id
     FOR UPDATE
  LOOP
    v_count := v_count + 1;
    IF v_claim.status <> 'registered' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'claim_not_registered',
                                'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    IF v_claim.employee_id IS NULL OR v_claim.liability_account = '2018' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'not_an_employee',
                                'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    IF v_employee_id IS NULL THEN
      v_employee_id := v_claim.employee_id;
      v_liability := v_claim.liability_account;
    ELSIF v_claim.employee_id <> v_employee_id THEN
      RETURN jsonb_build_object('ok', false, 'code', 'mixed_claimants');
    ELSIF v_claim.liability_account <> v_liability THEN
      -- The payout that books the debit takes one liability account.
      RETURN jsonb_build_object('ok', false, 'code', 'mixed_liability');
    END IF;
    IF EXISTS (SELECT 1 FROM public.salary_line_items sli
                WHERE sli.company_id = p_company_id
                  AND sli.source_expense_claim_id = v_claim.id) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'on_payslip',
                                'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    v_held := public.expense_claim_live_bank_payment(p_company_id, v_claim.id);
    IF v_held IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'already_in_payment',
                                'details', jsonb_build_object('claim_id', v_claim.id, 'payment_order_id', v_held));
    END IF;
    v_total := v_total + v_claim.amount_sek;
  END LOOP;

  IF v_count <> cardinality(v_ids) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'claims_not_found');
  END IF;
  IF v_total <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'the claims total must be above zero');
  END IF;

  -- 5. The employee card's account, digits only (the salary payment's rule).
  SELECT regexp_replace(coalesce(e.clearing_number, ''), '\D', '', 'g'),
         regexp_replace(coalesce(e.bank_account_number, ''), '\D', '', 'g'),
         left(btrim(coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, '')), 70)
    INTO v_clearing, v_account, v_name
    FROM public.employees e
   WHERE e.id = v_employee_id AND e.company_id = p_company_id;
  IF coalesce(v_clearing, '') !~ '^[0-9]{4,5}$' OR coalesce(v_account, '') !~ '^[0-9]{1,17}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'employee_bank_missing',
                              'details', jsonb_build_object('employee_id', v_employee_id));
  END IF;

  -- 6. How well the account is known: paid before by the bank, as salary or
  --    utlägg, to this employee; else unchecked.
  v_check := CASE WHEN EXISTS (
      SELECT 1 FROM public.payment_orders prior
       WHERE prior.company_id = p_company_id
         AND prior.purpose IN ('salary', 'expense_payout')
         AND prior.status = 'executed'
         AND prior.employee_id = v_employee_id
         AND prior.payee_clearing = v_clearing
         AND prior.payee_account = v_account)
    THEN 'known' ELSE 'unchecked' END;

  -- 7. Insert, with its event and its claims. A replay that raced this one
  --    past step 3 queued on the claim locks and was refused there.
  INSERT INTO public.payment_orders (
    company_id, user_id, purpose, supplier_invoice_id, employee_id, status,
    amount, currency, requested_execution_date, cash_account_id, debtor_snapshot,
    payee_type, payee_clearing, payee_account,
    payee_name, payee_source, payee_check,
    reference_type, reference, idempotency_key)
  VALUES (
    p_company_id, v_actor, 'expense_payout', NULL, v_employee_id, 'draft',
    v_total, 'SEK', p_requested_execution_date, p_cash_account_id, p_debtor_snapshot,
    'bank_account', v_clearing, v_account,
    CASE WHEN v_name = '' THEN '-' ELSE v_name END, 'employee', v_check,
    'message', v_reference, p_idempotency_key)
  RETURNING * INTO v_order;

  INSERT INTO public.payment_order_expense_claims (payment_order_id, expense_claim_id, company_id)
  SELECT v_order.id, id, p_company_id FROM unnest(v_ids) AS id;

  INSERT INTO public.payment_order_events (company_id, payment_order_id, event_type, to_status, actor_user_id, detail)
  VALUES (p_company_id, v_order.id, 'created', 'draft', v_actor,
          jsonb_build_object('purpose', 'expense_payout', 'claim_ids', to_jsonb(v_ids)));

  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_order));
END;
$function$;

REVOKE ALL ON FUNCTION public.create_expense_payout_payment_order(uuid, uuid[], uuid, jsonb, date, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_expense_payout_payment_order(uuid, uuid[], uuid, jsonb, date, text, text, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 7. create_expense_payout_batch: a claim in a live bank payment is that
--    payment's to book
-- ---------------------------------------------------------------------------
-- Restated from 20261018210500 with one check after ON_PAYSLIP. A claim held
-- by a live bank payment (step 5) is booked paid only against a bank row
-- (p_transaction_id): the payment's own debit once it is linked to one, any
-- row of the claims' total while the bank has taken the payment and no debit
-- is linked yet, and only all of the payment's claims together. Anything
-- else (a payout with no bank row, another row, a payment the bank has not
-- taken, some of its claims) would pay the person twice or leave a claim
-- behind: IN_BANK_PAYMENT, with the payment named.
CREATE OR REPLACE FUNCTION public.create_expense_payout_batch(p_company_id uuid, p_claim_ids uuid[], p_payout_date date, p_cash_account text, p_notes text DEFAULT NULL::text, p_user_id uuid DEFAULT NULL::uuid, p_transaction_id uuid DEFAULT NULL::uuid, p_actor_type text DEFAULT NULL::text, p_actor_label text DEFAULT NULL::text, p_event_ids uuid[] DEFAULT NULL::uuid[], p_event_mode text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid;
  v_ids uuid[];
  v_claim record;
  v_count integer := 0;
  v_first boolean := true;
  v_employee_id uuid;
  v_claimant_name text;
  v_claimant_key text;
  v_liability text;
  v_total numeric(15,2) := 0;
  v_period_id uuid;
  v_period_locked_at timestamptz;
  v_series text := 'A';
  v_series_raw text;
  v_batch_id uuid := gen_random_uuid();
  v_je_id uuid := gen_random_uuid();
  v_voucher_number integer;
  v_desc text;
  v_marked integer;
  v_tx record;
  v_tx_updated integer;
  v_debit text;
  v_payslip record;
  v_bank_payment record;
BEGIN
  IF auth.role() = 'service_role' THEN
    v_caller := COALESCE(p_user_id, auth.uid());
  ELSE
    v_caller := auth.uid();
  END IF;
  IF v_caller IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  -- Same gate as the expense tables' write policies (owner/admin/member);
  -- SECURITY DEFINER bypasses RLS, so the check has to be explicit.
  IF NOT EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = v_caller
      AND cm.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;

  SELECT ARRAY(SELECT DISTINCT unnest(p_claim_ids)) INTO v_ids;
  IF v_ids IS NULL OR cardinality(v_ids) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_CLAIMS');
  END IF;
  IF p_cash_account IS NULL OR p_cash_account !~ '^19[0-9]{2}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_CASH_ACCOUNT');
  END IF;

  PERFORM public.lock_cash_account_booking_state(p_company_id);

  -- Lock the claims. A concurrent caller for any of the same rows queues on
  -- this lock and, once this transaction commits, reads them as 'paid'.
  FOR v_claim IN
    SELECT ec.id, ec.status, ec.employee_id, ec.claimant_name, ec.liability_account, ec.amount_sek
    FROM public.expense_claims ec
    WHERE ec.id = ANY(v_ids)
      AND ec.company_id = p_company_id
    ORDER BY ec.id
    FOR UPDATE
  LOOP
    v_count := v_count + 1;
    IF v_claim.status <> 'registered' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_PAID',
        'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    -- A claim on a payslip line is repaid by that salary run (#2331): a bank
    -- transfer on top would pay the person twice. Remove the line from the
    -- draft payslip first if the bank path is the intended one.
    SELECT sr.id AS salary_run_id, sr.period_year, sr.period_month, sr.status
      INTO v_payslip
    FROM public.salary_line_items sli
    JOIN public.salary_run_employees sre ON sre.id = sli.salary_run_employee_id
    JOIN public.salary_runs sr ON sr.id = sre.salary_run_id
    WHERE sli.source_expense_claim_id = v_claim.id
      AND sli.company_id = p_company_id
    LIMIT 1;
    IF v_payslip.salary_run_id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ON_PAYSLIP',
        'details', jsonb_build_object(
          'claim_id', v_claim.id,
          'salary_run_id', v_payslip.salary_run_id,
          'salary_run_status', v_payslip.status,
          'period', v_payslip.period_year::text || '-' || lpad(v_payslip.period_month::text, 2, '0')));
    END IF;
    -- A claim a live bank payment pays (20261213210000) is booked against a
    -- bank row only: the payment's own debit once it is linked, any row of
    -- the total while the bank has taken it and no debit is linked yet.
    -- Anything else would pay the person twice.
    SELECT po.id, po.status, po.matched_transaction_id
      INTO v_bank_payment
    FROM public.payment_orders po
    WHERE po.id = public.expense_claim_live_bank_payment(p_company_id, v_claim.id)
      AND po.company_id = p_company_id;
    IF v_bank_payment.id IS NOT NULL
       AND NOT (
         p_transaction_id IS NOT NULL
         AND v_bank_payment.status IN ('accepted', 'executed')
         AND (v_bank_payment.matched_transaction_id IS NULL
              OR v_bank_payment.matched_transaction_id = p_transaction_id)
         -- Exactly the payment's claims: one booked alone would leave the
         -- others with a debit they no longer add up to.
         AND cardinality(v_ids) = (SELECT count(*) FROM public.payment_order_expense_claims o
                                    WHERE o.payment_order_id = v_bank_payment.id AND o.company_id = p_company_id)
         AND NOT EXISTS (SELECT 1 FROM public.payment_order_expense_claims o
                          WHERE o.payment_order_id = v_bank_payment.id AND o.company_id = p_company_id
                            AND NOT (o.expense_claim_id = ANY(v_ids)))
       ) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'IN_BANK_PAYMENT',
        'details', jsonb_build_object(
          'claim_id', v_claim.id,
          'payment_order_id', v_bank_payment.id,
          'payment_order_status', v_bank_payment.status));
    END IF;
    IF v_first THEN
      v_employee_id := v_claim.employee_id;
      v_claimant_name := v_claim.claimant_name;
      v_claimant_key := COALESCE(v_claim.employee_id::text, 'name:' || lower(btrim(v_claim.claimant_name)));
      v_liability := v_claim.liability_account;
      v_first := false;
    ELSE
      IF COALESCE(v_claim.employee_id::text, 'name:' || lower(btrim(v_claim.claimant_name))) <> v_claimant_key THEN
        RETURN jsonb_build_object('ok', false, 'code', 'MIXED_CLAIMANTS');
      END IF;
      IF v_claim.liability_account <> v_liability THEN
        RETURN jsonb_build_object('ok', false, 'code', 'MIXED_LIABILITY');
      END IF;
    END IF;
    v_total := v_total + v_claim.amount_sek;
  END LOOP;

  IF v_count <> cardinality(v_ids) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CLAIMS_NOT_FOUND');
  END IF;

  -- Bank-line mode: the transfer that repays these claims. Locked with the
  -- claims so a concurrent categorisation of the same row waits and then
  -- sees it booked. The amount must equal the claims exactly (öre): a partial
  -- transfer is a different payout, chosen by a different set of claims.
  IF p_transaction_id IS NOT NULL THEN
    SELECT t.id, t.amount, t.currency, t.date
      INTO v_tx
    FROM public.transactions t
    WHERE t.id = p_transaction_id
      AND t.company_id = p_company_id
    FOR UPDATE;
    IF v_tx.id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'TX_NOT_FOUND');
    END IF;
    IF public.is_transaction_booked(v_tx.id) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'TX_ALREADY_BOOKED');
    END IF;
    IF upper(COALESCE(v_tx.currency, 'SEK')) <> 'SEK' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'TX_CURRENCY',
        'details', jsonb_build_object('currency', v_tx.currency));
    END IF;
    IF v_tx.amount >= 0 OR round(-v_tx.amount, 2) <> v_total THEN
      RETURN jsonb_build_object('ok', false, 'code', 'TX_AMOUNT_MISMATCH',
        'details', jsonb_build_object('transaction_amount', v_tx.amount, 'claims_total', v_total));
    END IF;
  END IF;

  -- Open fiscal year covering the payout date (mirrors engine.findFiscalPeriod).
  SELECT fp.id, fp.locked_at
    INTO v_period_id, v_period_locked_at
  FROM public.fiscal_periods fp
  WHERE fp.company_id = p_company_id
    AND fp.period_start <= p_payout_date
    AND fp.period_end >= p_payout_date
    AND fp.is_closed = false
  ORDER BY fp.period_start DESC
  LIMIT 1;
  IF v_period_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FISCAL_PERIOD_NOT_FOUND');
  END IF;
  IF v_period_locked_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PERIOD_LOCKED',
      'details', jsonb_build_object('fiscal_period_id', v_period_id));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.chart_of_accounts a
    WHERE a.company_id = p_company_id
      AND a.account_number = p_cash_account
      AND COALESCE(a.is_active, true)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ACCOUNT_NOT_IN_CHART',
      'details', jsonb_build_object('account', p_cash_account));
  END IF;
  v_debit := CASE WHEN v_liability = '2018' THEN '2013' ELSE v_liability END;
  IF NOT EXISTS (
    SELECT 1 FROM public.chart_of_accounts a
    WHERE a.company_id = p_company_id
      AND a.account_number = v_debit
      AND COALESCE(a.is_active, true)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ACCOUNT_NOT_IN_CHART',
      'details', jsonb_build_object('account', v_debit));
  END IF;

  -- Voucher series: the per-source-type default from company_settings, 'A'
  -- otherwise (mirrors resolveDefaultSeriesForSource).
  SELECT cs.default_voucher_series_per_source_type ->> 'expense_payout'
    INTO v_series_raw
  FROM public.company_settings cs
  WHERE cs.company_id = p_company_id;
  IF v_series_raw ~ '^[A-Z]$' THEN
    v_series := v_series_raw;
  END IF;

  v_desc := 'Utbetalning utlägg: ' || v_claimant_name || ' (' || v_count || ' st)';

  INSERT INTO public.expense_payout_batches
    (id, company_id, user_id, employee_id, claimant_name, payout_date,
     cash_account, liability_account, total_sek, notes)
  VALUES
    (v_batch_id, p_company_id, v_caller, v_employee_id, v_claimant_name, p_payout_date,
     p_cash_account, v_liability, v_total, p_notes);

  INSERT INTO public.journal_entries
    (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
     entry_date, description, source_type, source_id, status, bank_booking_context)
  VALUES
    (v_je_id, v_caller, p_company_id, v_period_id, 0, v_series,
     p_payout_date, v_desc, 'expense_payout', v_batch_id, 'draft',
     CASE WHEN p_transaction_id IS NULL THEN '[]'::jsonb
       ELSE public.capture_bank_booking_context(p_company_id, ARRAY[p_transaction_id]) END);

  -- The posting port's events: expense.paid_out, one per
  -- claim. Linked to the draft
  -- before commit_journal_entry draws its number (20261018210000).
  PERFORM public.link_business_events_to_draft(
    p_company_id, v_je_id, p_event_ids, 'produced', p_event_mode);

  INSERT INTO public.journal_entry_lines
    (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order, line_description)
  VALUES
    (v_je_id, v_debit, v_total, 0, 'SEK', 0, v_desc),
    (v_je_id, p_cash_account, 0, v_total, 'SEK', 1, v_desc);

  -- WHO: the actor the application door passes (commitExpensePayoutBatch).
  SELECT voucher_number INTO v_voucher_number
  FROM public.commit_journal_entry(p_company_id, v_je_id, NULL, NULL, p_actor_type, p_actor_label);

  UPDATE public.expense_payout_batches
  SET journal_entry_id = v_je_id
  WHERE id = v_batch_id AND company_id = p_company_id;

  UPDATE public.expense_claims
  SET status = 'paid', payout_batch_id = v_batch_id
  WHERE id = ANY(v_ids)
    AND company_id = p_company_id
    AND status = 'registered';
  GET DIAGNOSTICS v_marked = ROW_COUNT;
  IF v_marked <> cardinality(v_ids) THEN
    -- Cannot happen while the rows are locked above; if it ever does, the
    -- exception rolls back the batch and the verifikat together.
    RAISE EXCEPTION 'create_expense_payout_batch: marked % of % claims paid', v_marked, cardinality(v_ids);
  END IF;

  IF p_transaction_id IS NOT NULL THEN
    -- Same stamp as the bulk-book RPCs: the 1:1 pointer plus is_business, so
    -- every "unbooked" predicate (inbox, worklist, badges) drops the row.
    UPDATE public.transactions
    SET journal_entry_id = v_je_id,
        is_business = TRUE,
        reconciliation_method = 'manual',
        link_basis = public.resolve_link_basis('user_confirmed', p_actor_type),
        link_evidence = NULL,
        updated_at = now()
    WHERE id = p_transaction_id
      AND company_id = p_company_id
      AND journal_entry_id IS NULL;
    GET DIAGNOSTICS v_tx_updated = ROW_COUNT;
    IF v_tx_updated <> 1 THEN
      RAISE EXCEPTION 'create_expense_payout_batch: transaction % could not be linked', p_transaction_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'batch_id', v_batch_id,
    'journal_entry_id', v_je_id,
    'voucher_number', v_voucher_number,
    'total_sek', v_total,
    'claim_count', cardinality(v_ids),
    'transaction_id', p_transaction_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.create_expense_payout_batch(uuid, uuid[], date, text, text, uuid, uuid, text, text, uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_expense_payout_batch(uuid, uuid[], date, text, text, uuid, uuid, text, text, uuid[], text) TO authenticated, service_role;

COMMENT ON FUNCTION public.create_expense_payout_batch(uuid, uuid[], date, text, text, uuid, uuid, text, text, uuid[], text) IS
  'Books one reimbursement transfer for N registered expense claims atomically: locks the claims (and the bank transaction when given), posts liability -> cash via commit_journal_entry, marks the claims paid and links the transaction. Refuses claims scheduled on a payslip line (ON_PAYSLIP) and claims a live bank payment pays, unless booked against that payment''s debit (IN_BANK_PAYMENT, 20261213210000). p_event_ids (the posting port''s expense.paid_out events, one per claim) are linked to the verifikat before its number is drawn; p_event_mode strict makes a refused link fail the payout, anything else logs it (20261018210500).';

NOTIFY pgrst, 'reload schema';
