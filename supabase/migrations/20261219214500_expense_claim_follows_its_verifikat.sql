-- An utlägg's debt account follows its verifikat when the verifikat is
-- corrected (#3547).
--
-- Registering an utlägg credits a debt account (2893, 2820, 2890, or 2018 for
-- an enskild firma's owner) and keeps it on expense_claims.liability_account,
-- and every payout debits the account kept there. Both rättelse paths let a
-- person move the debt to another account: correct_entry_lines_inline strikes
-- and replaces the line on the same verifikat, and a storno with a corrected
-- verifikat moves the claim's journal_entry_id to the new one. Neither told
-- the claim, so the payout debited the account the debt had left: the debt
-- stayed open on one account and an equal amount went missing on the other.
--
-- One rule, for both paths: the claim's account is the one debt account that
-- carries the claim's whole amount on its verifikat. It is applied when a
-- line rättelse is logged and when the claim's verifikat changes, which also
-- covers deleting a corrected verifikat that was the last one (the claim goes
-- back to the original). Nothing is guessed: where the verifikat carries the
-- amount on no debt account, or on more than one, the claim keeps the account
-- it has.
--
-- One person's claims can then be owed on two accounts and still be repaid by
-- one transfer, so a payout no longer needs them on the same one: it debits
-- each account with what is owed there. That is also why a claim a bank
-- payment holds follows its verifikat like any other: its debit is booked on
-- whatever the claims say then.
--
-- The debt account may be any 28xx account, not the four a registration uses:
-- people move the debt to the account they keep for it (2845 for one), and a
-- payout that debited anything else would be wrong in the same way. No claim
-- or batch is changed by this migration; a claim corrected before it is put
-- right when it is paid out (section 5).
--
-- pg-test: covered-by tests/pg/expense-claim-follows-verifikat.pg.test.ts

ALTER TABLE public.expense_claims
  DROP CONSTRAINT expense_claims_liability_account_check;
ALTER TABLE public.expense_claims
  ADD CONSTRAINT expense_claims_liability_account_check
  CHECK (liability_account = '2018' OR liability_account ~ '^28[0-9]{2}$');

ALTER TABLE public.expense_payout_batches
  DROP CONSTRAINT expense_payout_batches_liability_account_check;
ALTER TABLE public.expense_payout_batches
  ADD CONSTRAINT expense_payout_batches_liability_account_check
  CHECK (liability_account = '2018' OR liability_account ~ '^28[0-9]{2}$');

-- The debt account a verifikat carries a claim's amount on: the one 28xx
-- account (or 2018) whose net credit is exactly the amount. NULL when there
-- is none or more than one.
CREATE FUNCTION public.expense_claim_debt_account_of_entry(
  p_company_id uuid,
  p_entry_id   uuid,
  p_amount     numeric
)
RETURNS text
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT CASE WHEN count(*) = 1 THEN min(carrying.account_number) END
    FROM (
      SELECT jel.account_number
        FROM public.journal_entry_lines jel
        JOIN public.journal_entries je ON je.id = jel.journal_entry_id
       WHERE je.id = p_entry_id
         AND je.company_id = p_company_id
         AND (jel.account_number = '2018' OR jel.account_number ~ '^28[0-9]{2}$')
       GROUP BY jel.account_number
      HAVING round(sum(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)), 2) = round(p_amount, 2)
    ) carrying
$$;

REVOKE ALL ON FUNCTION public.expense_claim_debt_account_of_entry(uuid, uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expense_claim_debt_account_of_entry(uuid, uuid, numeric) TO service_role;

COMMENT ON FUNCTION public.expense_claim_debt_account_of_entry(uuid, uuid, numeric) IS
  'The one debt account (28xx, or 2018) a verifikat credits with exactly the given amount, or NULL. What expense_claims.liability_account follows when the claim''s verifikat is corrected (20261219214500).';

-- The given claims, each on the account its verifikat carries it on.
CREATE FUNCTION public.align_expense_claims_with_verifikat(
  p_company_id uuid,
  p_claim_ids  uuid[]
)
RETURNS void
LANGUAGE sql
SET search_path TO ''
AS $$
  UPDATE public.expense_claims ec
     SET liability_account = moved.account_number
    FROM (
      SELECT c.id,
             public.expense_claim_debt_account_of_entry(c.company_id, c.journal_entry_id, c.amount_sek) AS account_number
        FROM public.expense_claims c
       WHERE c.company_id = p_company_id
         AND c.id = ANY(p_claim_ids)
    ) moved
   WHERE ec.id = moved.id
     AND moved.account_number IS NOT NULL
     AND ec.liability_account <> moved.account_number
$$;

REVOKE ALL ON FUNCTION public.align_expense_claims_with_verifikat(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.align_expense_claims_with_verifikat(uuid, uuid[]) TO service_role;

-- The claim is moved to another verifikat: a storno with a corrected
-- verifikat, or the corrected one deleted again.
--
-- SECURITY DEFINER: a member's session moves the pointer and holds no right
-- to the functions.
CREATE FUNCTION public.expense_claim_follows_new_entry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  NEW.liability_account := COALESCE(
    public.expense_claim_debt_account_of_entry(NEW.company_id, NEW.journal_entry_id, NEW.amount_sek),
    NEW.liability_account);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_claim_follows_new_entry() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_claim_follows_new_entry
  BEFORE UPDATE OF journal_entry_id ON public.expense_claims
  FOR EACH ROW
  WHEN (NEW.journal_entry_id IS NOT NULL AND NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id)
  EXECUTE FUNCTION public.expense_claim_follows_new_entry();

-- The claim's verifikat is corrected in place: correct_entry_lines_inline
-- logs every line rättelse after the new lines stand, in the same
-- transaction.
CREATE FUNCTION public.expense_claim_follows_line_rattelse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM public.align_expense_claims_with_verifikat(NEW.company_id, ARRAY(
    SELECT c.id
      FROM public.expense_claims c
     WHERE c.company_id = NEW.company_id
       AND c.journal_entry_id = NEW.journal_entry_id));
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_claim_follows_line_rattelse() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_claim_follows_line_rattelse
  AFTER INSERT ON public.journal_entry_rattelse_log
  FOR EACH ROW
  WHEN (NEW.rattelse_type = 'lines')
  EXECUTE FUNCTION public.expense_claim_follows_line_rattelse();

-- A payslip line repays the claim on the account it copied from it, so the
-- line of a salary run that is not booked yet follows too. A booked run has
-- posted its verifikat and keeps what it booked.
CREATE FUNCTION public.payslip_line_follows_expense_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  UPDATE public.salary_line_items sli
     SET account_number = NEW.liability_account
    FROM public.salary_run_employees sre
    JOIN public.salary_runs sr ON sr.id = sre.salary_run_id
   WHERE sli.source_expense_claim_id = NEW.id
     AND sli.company_id = NEW.company_id
     AND sre.id = sli.salary_run_employee_id
     AND sr.status NOT IN ('booked', 'corrected')
     AND sli.account_number IS DISTINCT FROM NEW.liability_account;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.payslip_line_follows_expense_claim() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER payslip_line_follows_expense_claim
  AFTER UPDATE OF liability_account, journal_entry_id ON public.expense_claims
  FOR EACH ROW
  WHEN (NEW.liability_account IS DISTINCT FROM OLD.liability_account)
  EXECUTE FUNCTION public.payslip_line_follows_expense_claim();

-- ---------------------------------------------------------------------------
-- 5. A payout debits each account with what is owed there
-- ---------------------------------------------------------------------------

-- What a payout of these claims debits: one row per account. An enskild firma
-- owner's claim on 2018 (egen insättning) is repaid as eget uttag, 2013.
CREATE FUNCTION public.expense_payout_debits(
  p_company_id uuid,
  p_claim_ids  uuid[]
)
RETURNS TABLE (account_number text, amount_sek numeric)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT CASE WHEN ec.liability_account = '2018' THEN '2013' ELSE ec.liability_account END, sum(ec.amount_sek)
    FROM public.expense_claims ec
   WHERE ec.company_id = p_company_id
     AND ec.id = ANY(p_claim_ids)
   GROUP BY 1
$$;

REVOKE ALL ON FUNCTION public.expense_payout_debits(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expense_payout_debits(uuid, uuid[]) TO service_role;

ALTER TABLE public.expense_payout_batches ALTER COLUMN liability_account DROP NOT NULL;
COMMENT ON COLUMN public.expense_payout_batches.liability_account IS
  'The debt account the payout''s claims were owed on; NULL when they were owed on more than one (the verifikat has a line per account).';

-- Restated from 20261213235400 without the liability account: a claim a
-- payment holds still keeps its amount, its person and its company, and is
-- not deleted.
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

-- Restated from 20261213235400 without the refusal of claims on different
-- liability accounts (mixed_liability).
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
  SELECT ARRAY(SELECT DISTINCT x FROM unnest(p_claim_ids) AS x ORDER BY x) INTO v_ids;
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

  -- 3. The claims, locked before anything is read: a payout, a payslip
  --    line, another payment or a second send of this form for any of them
  --    queues here and then sees this one.
  PERFORM 1
     FROM public.expense_claims ec
    WHERE ec.id = ANY(v_ids)
      AND ec.company_id = p_company_id
    ORDER BY ec.id
    FOR UPDATE;

  -- 4. Replays: an existing idempotency_key returns its order when it is the
  --    same payment, an expense_payout order of exactly these claims from the
  --    same account with the same message. A key used for anything else (a
  --    form changed after a send whose answer was lost, another payment) is
  --    refused: the first payment stands as it was made.
  SELECT * INTO v_existing
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id AND po.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.purpose IS DISTINCT FROM 'expense_payout'
       OR v_existing.cash_account_id IS DISTINCT FROM p_cash_account_id
       OR v_existing.reference IS DISTINCT FROM v_reference
       OR ARRAY(SELECT o.expense_claim_id
                  FROM public.payment_order_expense_claims o
                 WHERE o.payment_order_id = v_existing.id AND o.company_id = p_company_id
                 ORDER BY o.expense_claim_id) IS DISTINCT FROM v_ids THEN
      RETURN jsonb_build_object('ok', false, 'code', 'idempotency_mismatch',
                                'details', jsonb_build_object('idempotency_key', p_idempotency_key,
                                                              'payment_order_id', v_existing.id));
    END IF;
    RETURN jsonb_build_object('ok', true, 'order', to_jsonb(v_existing));
  END IF;

  -- 5. Each claim, as it stands under the lock.
  FOR v_claim IN
    SELECT ec.id, ec.status, ec.employee_id, ec.liability_account, ec.amount_sek, ec.journal_entry_id
      FROM public.expense_claims ec
     WHERE ec.id = ANY(v_ids)
       AND ec.company_id = p_company_id
     ORDER BY ec.id
  LOOP
    v_count := v_count + 1;
    IF v_claim.status <> 'registered' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'claim_not_registered',
                                'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    -- Its verifikat still stands: Ta bort reverses it before the claim goes.
    IF EXISTS (SELECT 1 FROM public.journal_entries je
                WHERE je.id = v_claim.journal_entry_id
                  AND je.company_id = p_company_id
                  AND je.status <> 'posted') THEN
      RETURN jsonb_build_object('ok', false, 'code', 'claims_not_found',
                                'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    IF v_claim.employee_id IS NULL OR v_claim.liability_account = '2018' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'not_an_employee',
                                'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    IF v_employee_id IS NULL THEN
      v_employee_id := v_claim.employee_id;
    ELSIF v_claim.employee_id <> v_employee_id THEN
      RETURN jsonb_build_object('ok', false, 'code', 'mixed_claimants');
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

  -- 6. The employee card's account, digits only (the salary payment's rule).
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

  -- 7. How well the account is known: paid before by the bank, as salary or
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

  -- 8. Insert, with its event and its claims.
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

-- Restated from 20261213235400: one debit line per account instead of the
-- refusal MIXED_LIABILITY.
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
  v_missing_account text;
  v_debit_lines integer;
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
    SELECT ec.id, ec.status, ec.employee_id, ec.claimant_name, ec.amount_sek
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
    -- A claim a bank payment holds (20261213235400) is booked against that
    -- payment's own debit only, with the payment's other claims: anything
    -- else would pay the person twice.
    SELECT po.id, po.status, po.matched_transaction_id
      INTO v_bank_payment
    FROM public.payment_orders po
    WHERE po.id = public.expense_claim_live_bank_payment(p_company_id, v_claim.id)
      AND po.company_id = p_company_id;
    IF v_bank_payment.id IS NOT NULL
       AND NOT (
         p_transaction_id IS NOT NULL
         AND v_bank_payment.status = 'executed'
         AND v_bank_payment.matched_transaction_id IS NOT DISTINCT FROM p_transaction_id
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
      v_first := false;
    ELSE
      IF COALESCE(v_claim.employee_id::text, 'name:' || lower(btrim(v_claim.claimant_name))) <> v_claimant_key THEN
        RETURN jsonb_build_object('ok', false, 'code', 'MIXED_CLAIMANTS');
      END IF;
    END IF;
    v_total := v_total + v_claim.amount_sek;
  END LOOP;

  IF v_count <> cardinality(v_ids) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CLAIMS_NOT_FOUND');
  END IF;

  -- A claim whose verifikat was corrected before 20261219214500 still names
  -- the account the debt has left.
  PERFORM public.align_expense_claims_with_verifikat(p_company_id, v_ids);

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
  SELECT min(d.account_number) INTO v_missing_account
    FROM public.expense_payout_debits(p_company_id, v_ids) d
   WHERE NOT EXISTS (
     SELECT 1 FROM public.chart_of_accounts a
      WHERE a.company_id = p_company_id
        AND a.account_number = d.account_number
        AND COALESCE(a.is_active, true));
  IF v_missing_account IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ACCOUNT_NOT_IN_CHART',
      'details', jsonb_build_object('account', v_missing_account));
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
     p_cash_account,
     (SELECT CASE WHEN count(DISTINCT ec.liability_account) = 1 THEN min(ec.liability_account) END
        FROM public.expense_claims ec
       WHERE ec.id = ANY(v_ids) AND ec.company_id = p_company_id),
     v_total, p_notes);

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
  SELECT v_je_id, d.account_number, d.amount_sek, 0, 'SEK', row_number() OVER (ORDER BY d.account_number) - 1, v_desc
    FROM public.expense_payout_debits(p_company_id, v_ids) d;
  GET DIAGNOSTICS v_debit_lines = ROW_COUNT;
  INSERT INTO public.journal_entry_lines
    (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order, line_description)
  VALUES
    (v_je_id, p_cash_account, 0, v_total, 'SEK', v_debit_lines, v_desc);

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

NOTIFY pgrst, 'reload schema';
