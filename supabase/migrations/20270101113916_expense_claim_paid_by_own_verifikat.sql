-- An utlägg that its own verifikat pays is not owed, and that verifikat closes it.
-- pg-test: covered-by tests/pg/expense-payout-link.pg.test.ts
-- (5 by tests/pg/payment-orders-expense-payout.pg.test.ts)
--
-- Registering an utlägg books the cost against a debt to the person (28xx, or
-- 2018 for an enskild firma's owner). When the company paid the purchase after
-- all, its verifikat is corrected to credit the bank instead. A claim follows
-- its verifikat to another debt account (20261219214500) or amount
-- (20261230011500), but here there is no debt to follow: the claim stayed
-- registered, was listed as owed and could be paid out, which debits a debt the
-- books do not hold. The only way to close it was to remove it, which reverses
-- a verifikat that is right.
--
-- 1. expense_claims_paid_by_own_verifikat() is the rule: the verifikat that
--    books the claim now credits the bank and no debt account. The lists ask
--    it (src/lib/salary/expense-claim-payout-state.ts), and so do 2 to 5.
-- 2. create_expense_payout_batch refuses the claim: ALREADY_PAID, naming the
--    claim and the verifikat.
-- 3. link_expense_claims_to_verifikat takes that verifikat for the claim, and
--    no other (expense_payout_link_refusal): the claim is marked paid by it.
--    Nothing is booked and nothing is reversed, and the link is taken back as
--    any other (release_expense_payout_links).
-- 4. Nothing is owed on the claim (expense_payout_debits), so its link stays
--    through every rättelse that leaves it paid. When one brings the debt back
--    the link goes, as any link its verifikat does not cover
--    (move_expense_payout_links), and the claim is owed what the verifikat
--    credits: expense_claim_follows_line_rattelse lets the link go first.
--    Past a lock the original stays posted and every link to it stays too
--    (20261228165000), this one as well, until a person takes it back.
-- 5. A bank payment prepared before the verifikat was corrected is neither
--    approved nor sent for signing (freeze_expense_payout_payment_order), as
--    when the verifikat is reversed: it is cancelled, and the claim closed.
--
-- A verifikat that credits neither the bank nor a debt account is not read as
-- paid: what the claim is then is for a person to say, as before. So it is for
-- one corrected to a company card: a card books on 289x or 248x, and on 289x
-- the claim follows its verifikat there as to any debt account.
--
-- Restated: create_expense_payout_batch from 20261230071239,
-- expense_payout_link_refusal and expense_payout_debits from 20261228165000,
-- expense_claim_follows_line_rattelse from 20261230011500 and
-- freeze_expense_payout_payment_order from 20261213235400. What is added above
-- is the only change. No claim, payout, payment or verifikat is changed.

-- ---------------------------------------------------------------------------
-- 1. The rule
-- ---------------------------------------------------------------------------

-- The verifikat that pays each claim itself. No row for a claim that is owed.
--
-- The verifikat that books a claim is the one it names, or the rättelse of it
-- that stands: a verifikat in a locked period is corrected in a later one and
-- stays posted beside its storno, and the claim then goes on naming it. A
-- claim that only lost its link is found by its source, as the payout finds it.
--
-- SECURITY INVOKER: a session sees its own company's rows only.
CREATE FUNCTION public.expense_claims_paid_by_own_verifikat(p_company_id uuid, p_claim_ids uuid[])
RETURNS TABLE (expense_claim_id uuid, journal_entry_id uuid)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  WITH RECURSIVE booked AS (
    SELECT ec.id AS claim_id, je.id AS entry_id, je.status
      FROM public.expense_claims ec
      JOIN public.journal_entries je
        ON je.id = ec.journal_entry_id
       AND je.company_id = ec.company_id
     WHERE ec.company_id = p_company_id
       AND ec.id = ANY(p_claim_ids)
    UNION
    SELECT ec.id, je.id, je.status
      FROM public.expense_claims ec
      JOIN public.journal_entries je
        ON je.source_id = ec.id
       AND je.source_type = 'expense_claim'
       AND je.status = 'posted'
       AND je.company_id = ec.company_id
     WHERE ec.company_id = p_company_id
       AND ec.id = ANY(p_claim_ids)
       AND ec.journal_entry_id IS NULL
    UNION
    SELECT booked.claim_id, je.id, je.status
      FROM booked
      JOIN public.journal_entries je
        ON je.correction_of_id = booked.entry_id
       AND je.company_id = p_company_id
  )
  SELECT booked.claim_id, booked.entry_id
    FROM booked
   WHERE booked.status = 'posted'
     AND NOT EXISTS (
           SELECT 1 FROM public.journal_entries storno
            WHERE storno.reverses_id = booked.entry_id
              AND storno.company_id = p_company_id
              AND storno.status = 'posted')
     AND (SELECT sum(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0))
            FROM public.journal_entry_lines jel
           WHERE jel.journal_entry_id = booked.entry_id
             AND jel.account_number ~ '^19[0-9]{2}$') > 0
     AND NOT EXISTS (
           SELECT 1 FROM public.journal_entry_lines jel
            WHERE jel.journal_entry_id = booked.entry_id
              AND (jel.account_number = '2018' OR jel.account_number ~ '^28[0-9]{2}$')
            GROUP BY jel.account_number
           HAVING sum(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)) > 0)
$$;

REVOKE ALL ON FUNCTION public.expense_claims_paid_by_own_verifikat(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expense_claims_paid_by_own_verifikat(uuid, uuid[]) TO authenticated, service_role;

COMMENT ON FUNCTION public.expense_claims_paid_by_own_verifikat(uuid, uuid[]) IS
  'The given expense claims whose own verifikat credits the bank (19xx) and no debt account (28xx, 2018), each with that verifikat: the company paid the purchase itself and nothing is owed.';

-- ---------------------------------------------------------------------------
-- 2. The payout refuses it
-- ---------------------------------------------------------------------------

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
  v_own_entry_id uuid;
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
    SELECT ec.id, ec.status, ec.employee_id, ec.claimant_name, ec.amount_sek, ec.journal_entry_id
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
    -- A claim whose own verifikat is reversed or gone: nothing is owed on it.
    -- One that was booked and only lost its link is found by its source.
    IF NOT EXISTS (SELECT 1 FROM public.journal_entries je
                    WHERE je.id = v_claim.journal_entry_id
                      AND je.company_id = p_company_id
                      AND je.status = 'posted')
       AND (v_claim.journal_entry_id IS NOT NULL
            OR NOT EXISTS (SELECT 1 FROM public.journal_entries je
                            WHERE je.company_id = p_company_id
                              AND je.source_type = 'expense_claim'
                              AND je.source_id = v_claim.id
                              AND je.status = 'posted')) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'CLAIMS_NOT_FOUND',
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
    -- Its own verifikat credits the bank and no debt: the company paid the
    -- purchase itself, so nothing is owed. link_expense_claims_to_verifikat
    -- closes the claim with that verifikat.
    SELECT own.journal_entry_id INTO v_own_entry_id
      FROM public.expense_claims_paid_by_own_verifikat(p_company_id, ARRAY[v_claim.id]) own;
    IF v_own_entry_id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_PAID',
        'details', jsonb_build_object('claim_id', v_claim.id, 'journal_entry_id', v_own_entry_id));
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

-- ---------------------------------------------------------------------------
-- 3. Its own verifikat closes it
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.expense_payout_link_refusal(
  p_company_id       uuid,
  p_claim_ids        uuid[],
  p_journal_entry_id uuid
)
RETURNS text
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  WITH chain AS (
    SELECT * FROM public.expense_payout_link_chain(p_company_id, p_journal_entry_id)
  ), own AS (
    SELECT * FROM public.expense_claims_paid_by_own_verifikat(p_company_id, p_claim_ids)
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM chain) THEN 'ENTRY_NOT_FOUND'
    -- A claim its own verifikat pays was paid by that one and by no other.
    WHEN EXISTS (SELECT 1 FROM own) THEN
      CASE WHEN EXISTS (
             SELECT 1 FROM unnest(p_claim_ids) AS asked(claim_id)
              WHERE NOT EXISTS (
                      SELECT 1 FROM own
                       WHERE own.expense_claim_id = asked.claim_id
                         AND own.journal_entry_id = p_journal_entry_id))
        THEN 'ENTRY_NOT_ELIGIBLE' END
    WHEN NOT EXISTS (
           SELECT 1 FROM public.journal_entries je
            WHERE je.id = p_journal_entry_id
              AND je.company_id = p_company_id
              AND je.status = 'posted')
      -- A storno moved out of a locked year leaves its original posted.
      OR EXISTS (
           SELECT 1 FROM public.journal_entries storno
            WHERE storno.reverses_id = p_journal_entry_id
              AND storno.company_id = p_company_id
              AND storno.status = 'posted')
      -- What it was first booked as.
      OR NOT EXISTS (
           SELECT 1 FROM chain
            WHERE chain.correction_of_id IS NULL
              AND chain.source_type IN ('manual', 'bank_transaction', 'inbox_item', 'import'))
      THEN 'ENTRY_NOT_ELIGIBLE'
    WHEN EXISTS (SELECT 1 FROM public.expense_payout_link_shortfall(p_company_id, p_claim_ids, p_journal_entry_id))
      THEN 'ENTRY_TOO_SMALL'
  END
$$;

-- ---------------------------------------------------------------------------
-- 4. The link stays while nothing is owed
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.expense_payout_debits(p_company_id uuid, p_claim_ids uuid[])
RETURNS TABLE (account_number text, amount_sek numeric)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT CASE WHEN owed.account_number = '2018' THEN '2013' ELSE owed.account_number END, sum(owed.amount_sek)
    FROM (
      SELECT ec.amount_sek,
             COALESCE(public.expense_claim_debt_account_of_entry(ec.company_id, ec.journal_entry_id, ec.amount_sek),
                      ec.liability_account) AS account_number
        FROM public.expense_claims ec
       WHERE ec.company_id = p_company_id
         AND ec.id = ANY(p_claim_ids)
         AND ec.id NOT IN (
               SELECT own.expense_claim_id
                 FROM public.expense_claims_paid_by_own_verifikat(p_company_id, p_claim_ids) own)
    ) owed
   GROUP BY 1
$$;

-- The links first: a claim its verifikat owes again is registered when the
-- amount is asked, which only a registered claim follows.
CREATE OR REPLACE FUNCTION public.expense_claim_follows_line_rattelse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM public.move_expense_payout_links(NEW.company_id, NEW.journal_entry_id, NEW.journal_entry_id);
  UPDATE public.expense_claims ec
     SET liability_account = d.liability_account,
         amount_sek = d.amount_sek,
         vat_sek = d.vat_sek
    FROM public.expense_claims c
   CROSS JOIN LATERAL public.expense_claim_corrected_debt(c, NEW.journal_entry_id) d
   WHERE c.company_id = NEW.company_id
     AND c.journal_entry_id = NEW.journal_entry_id
     AND ec.id = c.id;
  PERFORM public.align_expense_claims_with_verifikat(NEW.company_id, ARRAY(
    SELECT c.id
      FROM public.expense_claims c
     WHERE c.company_id = NEW.company_id
       AND c.journal_entry_id = NEW.journal_entry_id));
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. A bank payment does not pay it either
-- ---------------------------------------------------------------------------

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
  IF OLD.expense_claims_released_at IS NOT NULL
     AND NEW.expense_claims_released_at IS DISTINCT FROM OLD.expense_claims_released_at THEN
    RAISE EXCEPTION 'payment_orders: the claims an utlägg payment let go stay released'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Forward only: an order the bank let go of goes back to approved
  -- (release_payment_order) whatever its claims are.
  IF OLD.purpose = 'expense_payout'
     AND ((OLD.status = 'draft' AND NEW.status = 'approved')
          OR (OLD.status = 'approved' AND NEW.status = 'submitted'))
     AND EXISTS (
       SELECT 1
         FROM public.payment_order_expense_claims poec
         JOIN public.expense_claims ec
           ON ec.id = poec.expense_claim_id AND ec.company_id = poec.company_id
         LEFT JOIN public.journal_entries je
           ON je.id = ec.journal_entry_id AND je.company_id = ec.company_id
        WHERE poec.payment_order_id = OLD.id
          AND poec.company_id = OLD.company_id
          AND (ec.status <> 'registered'
               OR (ec.journal_entry_id IS NOT NULL AND je.status IS DISTINCT FROM 'posted')
               OR EXISTS (SELECT 1 FROM public.expense_claims_paid_by_own_verifikat(ec.company_id, ARRAY[ec.id])))) THEN
    RAISE EXCEPTION 'payment_orders: utlägg payment % pays a claim that is no longer owed; cancel it and prepare a new one', OLD.id
      USING ERRCODE = 'check_violation',
            HINT = 'expense_payout_claim_gone';
  END IF;
  RETURN NEW;
END;
$$;

NOTIFY pgrst, 'reload schema';
