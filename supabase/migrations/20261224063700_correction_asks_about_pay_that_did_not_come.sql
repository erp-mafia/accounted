-- pg-test: covered-by tests/pg/salary-correction-pays-difference.pg.test.ts
-- A correction run no longer counts a pay as paid when its bank payment ended
-- without paying it.
--
-- A rättelsekörning pays each employee the difference against what the runs
-- it replaces already paid (20261027213117). "Already paid" was the largest
-- net on those runs, whatever had become of the payments: a salary the bank
-- refused, or one that somebody cancelled, counted as paid, the correction
-- paid only the difference, and nothing said that the rest was missing.
--
-- Nothing in the books says whether such a salary reached the employee
-- another way since (by hand in the online bank, in cash, by a payment file
-- nobody knows the outcome of), so a person says how much the employee has
-- got, on the correction. The answer is an event,
-- 'earlier_pay_answered', on the log of each payment that ended, with who and
-- when, and in detail the correction it was given on (salary_run_id) and the
-- amount. Until it is given, no path pays that employee on the correction.
--
-- This migration:
--   1. widens payment_order_events.event_type by that value;
--   2. replaces salary_run_payable_amounts (same signature and columns): for an
--      employee with a bank payment that ended unpaid, what the chain paid is
--      what a person has said. A chain where none did gives the same amounts as
--      before. payable is NULL while nobody has said and something may be left
--      to pay, as it already is when the corrected run cannot be found. The
--      application has the same rule in lib/salary/payment/payable.ts, and the
--      pg-real test pins that both agree;
--   3. replaces create_salary_payment_orders: one more refusal,
--      earlier_pay_unknown (step 6), for a payable that is not known. The rest
--      is unchanged from 20261027213117;
--   4. replaces salary_run_paid_by_bank: a run is not moved to paid while the
--      pay of one of its employees is not known, or the bank has paid them less
--      than the run is to. What it does is now a function of its own,
--      mark_salary_run_paid_by_bank, which the answer runs too;
--   5. adds answer_earlier_salary_pay, which writes the answer, when what it
--      was given on still holds, and takes away the payments it outdates;
--   6. replaces refuse_salary_payment_file_in_bank_payment: a payment file of a
--      correction is kept only when it pays what the answers leave to pay, and
--      no file is kept beside bank payments prepared at the same moment.

-- The writers of the table changed below wait at most this long.
SELECT set_config('lock_timeout', '5s', true);

-- ---------------------------------------------------------------------------
-- 1. One more event on a payment order: 'earlier_pay_answered'
-- ---------------------------------------------------------------------------
-- The list is the CHECK on payment_order_events.event_type (newest:
-- 20261213235400); this widens it by that value and changes nothing else. One
-- statement, so the old check is never dropped without the new one.
ALTER TABLE public.payment_order_events
  DROP CONSTRAINT IF EXISTS payment_order_events_event_type_check,
  ADD CONSTRAINT payment_order_events_event_type_check CHECK (event_type IN (
    'created', 'edited', 'approved', 'unapproved', 'submitted',
    'signing_started', 'status_changed', 'cancel_requested',
    'cancelled', 'matched', 'unmatched', 'error',
    'outcome_unknown', 'provider_cancelled', 'released', 'rebatched',
    'invoice_closed', 'recreated_after_expired_signing', 'claims_released',
    'earlier_pay_answered')) NOT VALID;
ALTER TABLE public.payment_order_events
  VALIDATE CONSTRAINT payment_order_events_event_type_check;

-- ---------------------------------------------------------------------------
-- 2. salary_run_payable_amounts(): what a person has said of an earlier pay
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER, and EXECUTE the service role's alone, as before.
CREATE OR REPLACE FUNCTION public.salary_run_payable_amounts(
  p_company_id    uuid,
  p_salary_run_id uuid
)
RETURNS TABLE (employee_id uuid, effective_net numeric, paid_before numeric, payable numeric)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  WITH RECURSIVE
  run AS (
    SELECT sr.corrects_run_id
      FROM public.salary_runs sr
     WHERE sr.id = p_salary_run_id
       AND sr.company_id = p_company_id
  ),
  -- The runs the correction replaces, the corrected run first. Depth-capped:
  -- a chain is a correction of a correction at most a handful of times.
  chain (run_id, next_id, depth) AS (
    SELECT prev.id, prev.corrects_run_id, 1
      FROM run
      JOIN public.salary_runs prev ON prev.id = run.corrects_run_id AND prev.company_id = p_company_id
    UNION ALL
    SELECT prev.id, prev.corrects_run_id, c.depth + 1
      FROM chain c
      JOIN public.salary_runs prev ON prev.id = c.next_id AND prev.company_id = p_company_id
     WHERE c.depth < 50
  ),
  current_run AS (
    SELECT sre.employee_id,
           round(sre.net_salary + (sre.tax_withheld - coalesce(sre.tax_withheld_override, sre.tax_withheld)), 2) AS effective_net
      FROM public.salary_run_employees sre
     WHERE sre.salary_run_id = p_salary_run_id
       AND sre.company_id = p_company_id
  ),
  -- The bank payment that speaks for a pay of the chain: the one that paid it
  -- or still may (there is at most one), else the newest that ended.
  payments AS (
    SELECT DISTINCT ON (o.salary_run_id, o.employee_id)
           o.id, o.salary_run_id, o.employee_id, o.amount,
           o.status IN ('rejected', 'failed', 'cancelled') AS ended
      FROM public.payment_orders o
     WHERE o.company_id = p_company_id
       AND o.purpose = 'salary'
       AND o.salary_run_id IN (SELECT c.run_id FROM chain c)
     ORDER BY o.salary_run_id, o.employee_id, o.status IN ('rejected', 'failed', 'cancelled'), o.created_at DESC, o.id DESC
  ),
  pays AS (
    SELECT sre.employee_id,
           greatest(round(sre.net_salary + (sre.tax_withheld - coalesce(sre.tax_withheld_override, sre.tax_withheld)), 2), 0) AS net,
           coalesce(po.ended, false) AS ended,
           CASE WHEN NOT po.ended THEN po.amount END AS by_bank,
           answer.amount AS said
      FROM chain c
      JOIN public.salary_run_employees sre ON sre.salary_run_id = c.run_id AND sre.company_id = p_company_id
      LEFT JOIN payments po ON po.salary_run_id = c.run_id AND po.employee_id = sre.employee_id
      -- The newest answer given on this correction.
      LEFT JOIN LATERAL (
        SELECT (e.detail ->> 'amount')::numeric AS amount
          FROM public.payment_order_events e
         WHERE e.payment_order_id = po.id
           AND e.company_id = p_company_id
           AND e.event_type = 'earlier_pay_answered'
           AND e.detail ->> 'salary_run_id' = p_salary_run_id::text
         ORDER BY e.occurred_at DESC, e.id DESC
         LIMIT 1
      ) answer ON po.ended
  ),
  -- An answer is written on every payment that had ended. One without it ended
  -- since, and two that differ were given on different knowledge: neither holds.
  known AS (
    SELECT p.employee_id,
           max(p.net) AS net,
           bool_or(p.ended) AS asked,
           coalesce(sum(p.by_bank), 0) AS by_bank,
           CASE WHEN count(p.said) = count(*) FILTER (WHERE p.ended) AND min(p.said) = max(p.said) THEN max(p.said) END AS said
      FROM pays p
     GROUP BY p.employee_id
  ),
  -- While nobody has said: what the bank has paid or still may, the least it can be.
  paid AS (
    SELECT k.employee_id,
           k.asked AND k.said IS NULL AS unknown,
           CASE WHEN k.asked THEN coalesce(k.said, k.by_bank) ELSE k.net END AS paid_before
      FROM known k
  )
  SELECT coalesce(cr.employee_id, p.employee_id),
         coalesce(cr.effective_net, 0),
         coalesce(p.paid_before, 0),
         CASE
           WHEN (SELECT run.corrects_run_id FROM run) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM chain) THEN NULL
           WHEN p.unknown AND cr.effective_net > p.paid_before THEN NULL
           ELSE coalesce(cr.effective_net, 0) - coalesce(p.paid_before, 0)
         END
    FROM current_run cr
    FULL JOIN paid p ON p.employee_id = cr.employee_id
$function$;

COMMENT ON FUNCTION public.salary_run_payable_amounts(uuid, uuid) IS
  'Per employee of a salary run: effective net, what the chain of runs a correction replaces already paid (the largest effective net on the chain; what a person has said, once a bank payment of the chain has ended without paying), and the payable amount (effective net minus that; the effective net for an ordinary run). payable is NULL when it is not known: nobody has said yet and something may be left to pay, or the corrected run is not in the company. Mirrors lib/salary/payment/payable.ts.';

REVOKE ALL ON FUNCTION public.salary_run_payable_amounts(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.salary_run_payable_amounts(uuid, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. create_salary_payment_orders(): nothing prepared on a guess
-- ---------------------------------------------------------------------------
-- Unchanged from 20261027213117 but for step 6.
CREATE OR REPLACE FUNCTION public.create_salary_payment_orders(
  p_company_id               uuid,
  p_salary_run_id            uuid,
  p_cash_account_id          uuid,
  p_debtor_snapshot          jsonb,
  p_requested_execution_date date,
  p_reference                text,
  p_idempotency_key          text,
  p_confirmed_unpaid         boolean DEFAULT false,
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
  v_run         public.salary_runs%ROWTYPE;
  v_existing    jsonb;
  v_mismatch    uuid;
  v_unanswered  jsonb;
  v_payees      jsonb;
  v_replaced    uuid[];
  v_live        int;
  v_missing     jsonb;
  v_orders      jsonb;
  v_constraint  text;
BEGIN
  -- 1. Actor + tenant guard (the shape of create_payment_orders). Only the
  --    service role holds EXECUTE; the session branch stays as defence in
  --    depth.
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
  --    the same company through the composite FK). The key leaves room for
  --    the colon and the employee id within the column's 200 characters.
  IF p_idempotency_key IS NULL OR length(p_idempotency_key) NOT BETWEEN 1 AND 160
     OR p_salary_run_id IS NULL
     OR p_cash_account_id IS NULL
     OR p_requested_execution_date IS NULL
     OR jsonb_typeof(p_debtor_snapshot) IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload',
                              'details', 'run, cash account, debtor, execution date and idempotency_key are required');
  END IF;
  IF p_reference IS NULL OR length(btrim(p_reference)) NOT BETWEEN 1 AND 140 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'the message is 1 to 140 characters');
  END IF;

  -- 3. The run, locked: a second preparation, an unapprove and the paid
  --    step queue behind this one.
  SELECT * INTO v_run
    FROM public.salary_runs sr
   WHERE sr.id = p_salary_run_id AND sr.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'run_not_found');
  END IF;

  -- 4. Replays: an existing key returns its orders, but only salary orders
  --    of this run; a key used for anything else is a caller bug.
  SELECT po.id INTO v_mismatch
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id
     AND left(po.idempotency_key, length(p_idempotency_key) + 1) = p_idempotency_key || ':'
     AND (po.purpose IS DISTINCT FROM 'salary' OR po.salary_run_id IS DISTINCT FROM p_salary_run_id)
   LIMIT 1;
  IF v_mismatch IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'idempotency_mismatch',
                              'details', jsonb_build_object('idempotency_key', p_idempotency_key,
                                                            'payment_order_id', v_mismatch));
  END IF;
  SELECT jsonb_agg(to_jsonb(po) ORDER BY po.created_at, po.id) INTO v_existing
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id
     AND left(po.idempotency_key, length(p_idempotency_key) + 1) = p_idempotency_key || ':';
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'orders', v_existing, 'replaced_draft_ids', '[]'::jsonb);
  END IF;

  -- 5. A run that is not approved may already be paid: the book step marks
  --    it paid by itself, and a payment file may have paid it. The person
  --    confirms it was not before anything is prepared.
  IF v_run.status NOT IN ('approved', 'paid', 'booked') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'run_not_payable',
                              'details', jsonb_build_object('status', v_run.status));
  END IF;
  IF (v_run.status <> 'approved' OR v_run.payment_file_generated_at IS NOT NULL)
     AND NOT coalesce(p_confirmed_unpaid, false) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'confirmation_required',
                              'details', jsonb_build_object('status', v_run.status,
                                                            'payment_file_generated_at', v_run.payment_file_generated_at));
  END IF;

  -- 6. Who is paid: every employee with a positive payable amount
  --    (salary_run_payable_amounts: the effective net, or for a correction
  --    the difference against what the corrected chain already paid) and no
  --    payment approved, at the bank or executed. A payment that was
  --    rejected, failed or cancelled leaves the employee to be paid again; a
  --    draft nobody approved is replaced below. An overpaid employee (a
  --    negative payable) is never paid. One whose payable is not known (an
  --    earlier bank payment ended without paying, and nobody has said how much
  --    they have got) stops them all: nothing is prepared on a guess. Both are
  --    read in one statement, so an answer of the bank in between leaves
  --    nobody out unsaid.
  SELECT jsonb_agg(jsonb_build_object(
           'employee_id', x.employee_id, 'amount', x.amount,
           'clearing', x.clearing, 'account', x.account, 'name', x.name) ORDER BY x.name, x.employee_id)
           FILTER (WHERE x.amount IS NOT NULL),
         jsonb_agg(jsonb_build_object('employee_id', x.employee_id, 'name', x.name) ORDER BY x.name, x.employee_id)
           FILTER (WHERE x.amount IS NULL)
    INTO v_payees, v_unanswered
    FROM (
      SELECT pa.employee_id,
             pa.payable AS amount,
             regexp_replace(coalesce(e.clearing_number, ''), '\D', '', 'g') AS clearing,
             regexp_replace(coalesce(e.bank_account_number, ''), '\D', '', 'g') AS account,
             left(btrim(coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, '')), 140) AS name
        FROM public.salary_run_payable_amounts(p_company_id, p_salary_run_id) pa
        JOIN public.employees e ON e.id = pa.employee_id AND e.company_id = p_company_id
       WHERE (pa.payable > 0 OR (pa.payable IS NULL AND pa.effective_net > 0))
         AND NOT EXISTS (
           SELECT 1 FROM public.payment_orders po
            WHERE po.company_id = p_company_id
              AND po.salary_run_id = p_salary_run_id
              AND po.employee_id = pa.employee_id
              AND po.purpose = 'salary'
              AND po.status IN ('approved', 'submitted', 'awaiting_signature',
                                'awaiting_second_signer', 'accepted', 'executed'))
    ) x;

  IF v_unanswered IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'earlier_pay_unknown',
                              'details', jsonb_build_object('employees', v_unanswered));
  END IF;
  IF v_payees IS NULL THEN
    SELECT count(*) INTO v_live
      FROM public.payment_orders po
     WHERE po.company_id = p_company_id
       AND po.salary_run_id = p_salary_run_id
       AND po.purpose = 'salary'
       AND po.status IN ('approved', 'submitted', 'awaiting_signature',
                         'awaiting_second_signer', 'accepted', 'executed');
    RETURN jsonb_build_object('ok', false, 'code', 'nothing_to_pay',
                              'details', jsonb_build_object('in_payment', v_live));
  END IF;

  -- 7. Every payee needs a domestic account the order can carry. The
  --    service names a wrong one first (payeeAccountProblem); this is the
  --    last word on its shape. Checked before anything is written.
  SELECT jsonb_agg(jsonb_build_object('employee_id', p.employee_id, 'name', p.name) ORDER BY p.name) INTO v_missing
    FROM jsonb_to_recordset(v_payees) AS p(employee_id uuid, amount numeric, clearing text, account text, name text)
   WHERE p.clearing !~ '^[0-9]{4,5}$' OR p.account !~ '^[0-9]{1,17}$';
  IF v_missing IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'employee_bank_missing',
                              'details', jsonb_build_object('employees', v_missing));
  END IF;

  -- 8. The run's drafts nobody approved go first: the unique index allows
  --    one live order per employee, and the latest preparation wins.
  WITH cancelled AS (
    UPDATE public.payment_orders po
       SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor
     WHERE po.company_id = p_company_id
       AND po.salary_run_id = p_salary_run_id
       AND po.purpose = 'salary'
       AND po.status = 'draft'
    RETURNING po.id
  )
  SELECT array_agg(id) INTO v_replaced FROM cancelled;
  IF v_replaced IS NOT NULL THEN
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
    SELECT p_company_id, id, 'cancelled', 'draft', 'cancelled', v_actor,
           jsonb_build_object('replaced_by_new_draft', true)
      FROM unnest(v_replaced) AS id;
  END IF;

  -- 9. Insert, with their events. A race the lock above did not see ends in
  --    a clean refusal, not an error.
  BEGIN
    WITH inserted AS (
      INSERT INTO public.payment_orders (
        company_id, user_id, purpose, supplier_invoice_id, salary_run_id, employee_id, status,
        amount, currency, requested_execution_date, cash_account_id, debtor_snapshot,
        payee_type, payee_clearing, payee_account, payee_name, payee_source, payee_check,
        reference_type, reference, idempotency_key)
      SELECT
        p_company_id, v_actor, 'salary', NULL, p_salary_run_id, p.employee_id, 'draft',
        p.amount, 'SEK', p_requested_execution_date, p_cash_account_id, p_debtor_snapshot,
        'bank_account', p.clearing, p.account, CASE WHEN p.name = '' THEN '-' ELSE p.name END, 'employee',
        CASE WHEN EXISTS (
          SELECT 1 FROM public.payment_orders prior
           WHERE prior.company_id = p_company_id
             AND prior.purpose = 'salary'
             AND prior.employee_id = p.employee_id
             AND prior.status = 'executed'
             AND prior.payee_clearing = p.clearing
             AND prior.payee_account = p.account) THEN 'known' ELSE 'unchecked' END,
        'message', btrim(p_reference), p_idempotency_key || ':' || p.employee_id::text
      FROM jsonb_to_recordset(v_payees) AS p(employee_id uuid, amount numeric, clearing text, account text, name text)
      RETURNING *
    ), events AS (
      INSERT INTO public.payment_order_events (company_id, payment_order_id, event_type, to_status, actor_user_id)
      SELECT p_company_id, i.id, 'created', 'draft', v_actor FROM inserted i
    )
    SELECT jsonb_agg(to_jsonb(i) ORDER BY i.payee_name, i.id) INTO v_orders FROM inserted i;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'uq_payment_orders_live_salary_per_employee' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'already_in_payment', 'details', '{}'::jsonb);
    END IF;
    RAISE;
  END;

  RETURN jsonb_build_object('ok', true, 'orders', v_orders,
                            'replaced_draft_ids', to_jsonb(coalesce(v_replaced, '{}'::uuid[])));
END;
$function$;

REVOKE ALL ON FUNCTION public.create_salary_payment_orders(uuid, uuid, uuid, jsonb, date, text, text, boolean, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_salary_payment_orders(uuid, uuid, uuid, jsonb, date, text, text, boolean, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 4. A run the bank has paid waits for a pay that is not known, or not whole
-- ---------------------------------------------------------------------------
-- An approved run moves to paid once the bank has paid every employee what the
-- run is to pay them. One whose payable is not known holds it back, also with a
-- payment from this run: nobody knows yet whether it was all of it. So does one
-- the bank has paid less, when an earlier pay ended after the correction's own.
CREATE OR REPLACE FUNCTION public.mark_salary_run_paid_by_bank(
  p_company_id    uuid,
  p_salary_run_id uuid
)
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  -- Locked, so that the bank's last payment and a person's last answer, each
  -- in its own transaction, do not both miss the other.
  PERFORM 1
    FROM public.salary_runs sr
   WHERE sr.id = p_salary_run_id AND sr.company_id = p_company_id AND sr.status = 'approved'
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.salary_run_payable_amounts(p_company_id, p_salary_run_id) pa
     WHERE (pa.payable IS NULL AND pa.effective_net > 0)
        OR pa.payable > (
             SELECT coalesce(sum(po.amount), 0) FROM public.payment_orders po
              WHERE po.company_id = p_company_id
                AND po.salary_run_id = p_salary_run_id
                AND po.employee_id = pa.employee_id
                AND po.purpose = 'salary'
                AND po.status = 'executed')
  ) THEN
    UPDATE public.salary_runs
       SET status = 'paid', paid_at = now()
     WHERE id = p_salary_run_id
       AND company_id = p_company_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_salary_run_paid_by_bank(uuid, uuid) FROM PUBLIC, anon, authenticated;

-- The trigger (AFTER UPDATE OF status ON payment_orders) stays as it is.
CREATE OR REPLACE FUNCTION public.salary_run_paid_by_bank()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  PERFORM public.mark_salary_run_paid_by_bank(NEW.company_id, NEW.salary_run_id);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.salary_run_paid_by_bank() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. answer_earlier_salary_pay(): how much an employee has got
-- ---------------------------------------------------------------------------
-- p_salary_run_id is the correction the answer is given on. p_answers holds one
-- {payment_order_id, answered_at, amount} for every payment that ended, the same
-- amount for all of one employee's: everything they have got of this salary but
-- the correction's own bank payments. answered_at and p_file_made_at are what
-- the person saw: the last answer about the payment, and the correction's
-- payment file. The caller (lib/salary/payment/earlier-pay.ts) has read the
-- payments as ones of the correction's chain.
--
-- After it, no payment of the correction to one of them can be signed with
-- another amount than what is left: one not at the bank yet goes, and while one
-- waits there for a BankID no answer is taken.
CREATE OR REPLACE FUNCTION public.answer_earlier_salary_pay(
  p_company_id    uuid,
  p_salary_run_id uuid,
  p_file_made_at  timestamptz,
  p_answers       jsonb,
  p_user_id       uuid DEFAULT NULL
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
  v_status      text;
  v_file_made   timestamptz;
BEGIN
  -- 1. Actor + tenant guard, as in create_salary_payment_orders.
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

  IF jsonb_typeof(p_answers) IS DISTINCT FROM 'array' OR p_answers = '[]'::jsonb OR EXISTS (
    SELECT 1
      FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid, amount numeric)
     WHERE a.payment_order_id IS NULL OR a.amount IS NULL OR a.amount < 0 OR a.amount <> round(a.amount, 2)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'a payment and an amount of zero or more are required');
  END IF;

  -- 2. The correction, locked: no payment of it is prepared, and no payment
  --    file of it kept, beside the answer.
  SELECT sr.status, sr.payment_file_generated_at INTO v_status, v_file_made
    FROM public.salary_runs sr
   WHERE sr.id = p_salary_run_id AND sr.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'run_not_found');
  END IF;
  -- A corrected one pays nobody: the correction of it asks.
  IF v_status = 'corrected' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'run_corrected');
  END IF;

  -- 3. What the person saw still holds: nobody has answered since, and no
  --    payment file has been made that they would not have counted.
  IF v_file_made IS DISTINCT FROM p_file_made_at OR EXISTS (
    SELECT 1
      FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid, answered_at timestamptz)
     WHERE a.answered_at IS DISTINCT FROM (
             SELECT max(e.occurred_at) FROM public.payment_order_events e
              WHERE e.payment_order_id = a.payment_order_id
                AND e.company_id = p_company_id
                AND e.event_type = 'earlier_pay_answered'
                AND e.detail ->> 'salary_run_id' = p_salary_run_id::text)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'changed');
  END IF;

  -- 4. The correction's own payments that the bank does not have, locked, so
  --    that none is claimed for a signing beside the answer. One that waits
  --    for a BankID, or comes back from it, would be signed with the amount it
  --    has: it is signed or cancelled first.
  PERFORM 1
     FROM public.payment_orders po
    WHERE po.company_id = p_company_id
      AND po.salary_run_id = p_salary_run_id
      AND po.purpose = 'salary'
      AND po.status IN ('draft', 'approved')
    ORDER BY po.id
      FOR NO KEY UPDATE;
  IF EXISTS (
    SELECT 1
      FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid)
      JOIN public.payment_orders ended ON ended.id = a.payment_order_id AND ended.company_id = p_company_id
      JOIN public.payment_orders own ON own.employee_id = ended.employee_id AND own.company_id = p_company_id
     WHERE own.salary_run_id = p_salary_run_id
       AND own.purpose = 'salary'
       AND own.status IN ('submitted', 'awaiting_signature')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'in_signing');
  END IF;

  -- 5. The answer, on each payment's own log.
  INSERT INTO public.payment_order_events (company_id, payment_order_id, event_type, actor_user_id, detail, occurred_at)
  SELECT po.company_id, po.id, 'earlier_pay_answered', v_actor,
         jsonb_build_object('salary_run_id', p_salary_run_id, 'amount', a.amount), clock_timestamp()
    FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid, amount numeric)
    JOIN public.payment_orders po ON po.id = a.payment_order_id
   WHERE po.company_id = p_company_id
     AND po.purpose = 'salary'
     AND po.status IN ('rejected', 'failed', 'cancelled');

  -- 6. The payments locked above that no longer pay what is left go, approved
  --    or not.
  WITH outdated AS (
    SELECT po.id, po.status
      FROM public.payment_orders po
      JOIN public.salary_run_payable_amounts(p_company_id, p_salary_run_id) pa ON pa.employee_id = po.employee_id
     WHERE po.company_id = p_company_id
       AND po.salary_run_id = p_salary_run_id
       AND po.purpose = 'salary'
       AND po.status IN ('draft', 'approved')
       AND po.amount <> pa.payable
  ), gone AS (
    UPDATE public.payment_orders po
       SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor
      FROM outdated
     WHERE po.id = outdated.id
  )
  INSERT INTO public.payment_order_events
    (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
  SELECT p_company_id, id, 'cancelled', status, 'cancelled', v_actor,
         jsonb_build_object('reason', 'earlier_pay_answered')
    FROM outdated;

  -- 7. The bank may have paid everyone else already: with the last answer the
  --    correction is paid.
  IF EXISTS (
    SELECT 1 FROM public.payment_orders po
     WHERE po.company_id = p_company_id
       AND po.salary_run_id = p_salary_run_id
       AND po.purpose = 'salary'
       AND po.status = 'executed'
  ) THEN
    PERFORM public.mark_salary_run_paid_by_bank(p_company_id, p_salary_run_id);
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$function$;

REVOKE ALL ON FUNCTION public.answer_earlier_salary_pay(uuid, uuid, timestamptz, jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.answer_earlier_salary_pay(uuid, uuid, timestamptz, jsonb, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 6. A payment file of a correction pays what the answers leave to pay
-- ---------------------------------------------------------------------------
-- The trigger (BEFORE INSERT ON salary_payment_files) stays as it is, and so
-- does what it refused before (20261027100000). A file is worked out by the
-- application and then archived here. An answer given in between would leave a
-- file that pays by the old one, counted as if it paid by the new one.
CREATE OR REPLACE FUNCTION public.refuse_salary_payment_file_in_bank_payment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_corrects uuid;
BEGIN
  -- Locked, so that the file waits for an answer and for bank payments being
  -- prepared (both lock the run), and they for the file.
  SELECT sr.corrects_run_id INTO v_corrects
    FROM public.salary_runs sr
   WHERE sr.id = NEW.salary_run_id AND sr.company_id = NEW.company_id
     FOR NO KEY UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.payment_orders po
     WHERE po.company_id = NEW.company_id
       AND po.salary_run_id = NEW.salary_run_id
       AND po.purpose = 'salary'
       AND po.status IN ('draft', 'approved', 'submitted', 'awaiting_signature',
                         'awaiting_second_signer', 'accepted', 'executed')) THEN
    RAISE EXCEPTION 'salary run % is paid through the bank: a payment file would pay it a second time', NEW.salary_run_id
      USING ERRCODE = 'check_violation',
            HINT = 'salary_run_in_bank_payment';
  END IF;

  IF v_corrects IS NOT NULL AND NEW.total_amount IS DISTINCT FROM (
    SELECT CASE WHEN bool_and(pa.payable IS NOT NULL) THEN sum(greatest(pa.payable, 0)) END
      FROM public.salary_run_payable_amounts(NEW.company_id, NEW.salary_run_id) pa
  ) THEN
    RAISE EXCEPTION 'the payment file of salary run % does not pay what is left to pay: it is to be made again', NEW.salary_run_id
      USING ERRCODE = 'check_violation',
            HINT = 'salary_run_payable_changed';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_salary_payment_file_in_bank_payment() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
