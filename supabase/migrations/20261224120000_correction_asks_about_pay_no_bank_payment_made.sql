-- pg-test: covered-by tests/pg/salary-correction-pays-difference.pg.test.ts
-- A correction run no longer counts a pay as paid when no bank payment has
-- made it: it asks.
--
-- A rättelsekörning pays each employee the difference against what the runs it
-- replaces already paid. Since 20261224063700 a person says how much that is
-- once a bank payment of those runs has ended without paying. A run without
-- bank payments still counted as paid, though it may have been corrected before
-- anybody was paid: only a booked run can be corrected, booking it marks it
-- paid whether it is or not, and nobody knows whether the bank got a payment
-- file. Its correction then paid only the difference.
--
-- Now what the bank payments paid, or still may pay, is what counts. When that
-- is less than the runs were to bring the employee to, the same question is
-- asked, and until it is answered no path pays that employee on the correction.
--
-- This migration:
--   1. lets the answer, the event 'earlier_pay_answered', stand without a bank
--      payment: detail then names the employee (employee_id) beside the
--      correction it was given on and the amount;
--   2. replaces salary_run_payable_amounts (same signature and columns) with
--      the rule above. The application has the same rule in
--      lib/salary/payment/payable.ts, and the pg-real test pins that both agree;
--   3. replaces answer_earlier_salary_pay (same signature), which takes an
--      answer about an employee where no payment ended.

-- The writers of the table changed below wait at most this long.
SELECT set_config('lock_timeout', '5s', true);

-- ---------------------------------------------------------------------------
-- 1. An answer about an employee, not a payment
-- ---------------------------------------------------------------------------
-- An event is about a payment or a signing (20261010090000), and now also an
-- answer about an employee. One statement, so the old check is never dropped
-- without the new one.
ALTER TABLE public.payment_order_events
  DROP CONSTRAINT IF EXISTS payment_order_events_subject,
  ADD CONSTRAINT payment_order_events_subject CHECK (
    payment_order_id IS NOT NULL OR batch_id IS NOT NULL
    OR (event_type = 'earlier_pay_answered' AND detail ? 'salary_run_id' AND detail ? 'employee_id')) NOT VALID;
ALTER TABLE public.payment_order_events
  VALIDATE CONSTRAINT payment_order_events_subject;

-- ---------------------------------------------------------------------------
-- 2. salary_run_payable_amounts(): what the bank payments paid, or a person says
-- ---------------------------------------------------------------------------
-- Unchanged from 20261224063700 but for known, answers and paid.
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
           bool_or(p.ended) AS ended,
           coalesce(sum(p.by_bank), 0) AS by_bank,
           CASE WHEN count(p.said) = count(*) FILTER (WHERE p.ended) AND min(p.said) = max(p.said) THEN max(p.said) END AS said
      FROM pays p
     GROUP BY p.employee_id
  ),
  -- Where none ended, it is of the employee: the newest given on this correction.
  answers AS (
    SELECT DISTINCT ON (e.detail ->> 'employee_id')
           e.detail ->> 'employee_id' AS employee_id,
           (e.detail ->> 'amount')::numeric AS said
      FROM public.payment_order_events e
     WHERE e.company_id = p_company_id
       AND e.payment_order_id IS NULL
       AND e.event_type = 'earlier_pay_answered'
       AND e.detail ->> 'salary_run_id' = p_salary_run_id::text
     ORDER BY e.detail ->> 'employee_id', e.occurred_at DESC, e.id DESC
  ),
  -- What the bank has paid or still may, unless that is less than the runs were to bring them to, or a payment ended:
  -- then what somebody has said. While nobody has, the least it can be.
  paid AS (
    SELECT k.employee_id,
           (k.ended OR k.by_bank < k.net) AND coalesce(k.said, a.said) IS NULL AS unknown,
           coalesce(k.said, a.said, k.by_bank) AS paid_before
      FROM known k
      LEFT JOIN answers a ON a.employee_id = k.employee_id::text AND NOT k.ended AND k.by_bank < k.net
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
  'Per employee of a salary run: effective net, what the chain of runs a correction replaces already paid (what its bank payments paid or still may; what a person has said, when that is less than the largest effective net on the chain or a bank payment of the chain has ended without paying), and the payable amount (effective net minus that; the effective net for an ordinary run). payable is NULL when it is not known: nobody has said yet and something may be left to pay, or the corrected run is not in the company. Mirrors lib/salary/payment/payable.ts.';

REVOKE ALL ON FUNCTION public.salary_run_payable_amounts(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.salary_run_payable_amounts(uuid, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. answer_earlier_salary_pay(): about a payment that ended, or an employee
-- ---------------------------------------------------------------------------
-- p_salary_run_id is the correction the answer is given on. p_answers holds one
-- {payment_order_id, answered_at, amount} for every payment that ended, the same
-- amount for all of one employee's, or one {employee_id, answered_at, amount}
-- for an employee no payment ended for: everything they have got of this salary
-- but the correction's own bank payments. Unchanged from 20261224063700 but for
-- the employee in the payload and in steps 3 to 5.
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
      FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid, employee_id uuid, amount numeric)
     WHERE num_nonnulls(a.payment_order_id, a.employee_id) <> 1 OR a.amount IS NULL OR a.amount < 0 OR a.amount <> round(a.amount, 2)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'a payment or an employee, and an amount of zero or more, are required');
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
      FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid, employee_id uuid, answered_at timestamptz)
     WHERE a.answered_at IS DISTINCT FROM (
             SELECT max(e.occurred_at) FROM public.payment_order_events e
              WHERE (e.payment_order_id = a.payment_order_id
                     OR (e.payment_order_id IS NULL AND e.detail ->> 'employee_id' = a.employee_id::text))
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
      FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid, employee_id uuid)
      LEFT JOIN public.payment_orders ended ON ended.id = a.payment_order_id AND ended.company_id = p_company_id
      JOIN public.payment_orders own ON own.employee_id = coalesce(ended.employee_id, a.employee_id) AND own.company_id = p_company_id
     WHERE own.salary_run_id = p_salary_run_id
       AND own.purpose = 'salary'
       AND own.status IN ('submitted', 'awaiting_signature')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'in_signing');
  END IF;

  -- 5. The answer, on each payment's own log, or of the employee where none ended.
  INSERT INTO public.payment_order_events (company_id, payment_order_id, event_type, actor_user_id, detail, occurred_at)
  SELECT po.company_id, po.id, 'earlier_pay_answered', v_actor,
         jsonb_build_object('salary_run_id', p_salary_run_id, 'amount', a.amount), clock_timestamp()
    FROM jsonb_to_recordset(p_answers) AS a(payment_order_id uuid, amount numeric)
    JOIN public.payment_orders po ON po.id = a.payment_order_id
   WHERE po.company_id = p_company_id
     AND po.purpose = 'salary'
     AND po.status IN ('rejected', 'failed', 'cancelled');
  INSERT INTO public.payment_order_events (company_id, event_type, actor_user_id, detail, occurred_at)
  SELECT em.company_id, 'earlier_pay_answered', v_actor,
         jsonb_build_object('salary_run_id', p_salary_run_id, 'employee_id', em.id, 'amount', a.amount), clock_timestamp()
    FROM jsonb_to_recordset(p_answers) AS a(employee_id uuid, amount numeric)
    JOIN public.employees em ON em.id = a.employee_id
   WHERE em.company_id = p_company_id;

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

NOTIFY pgrst, 'reload schema';
