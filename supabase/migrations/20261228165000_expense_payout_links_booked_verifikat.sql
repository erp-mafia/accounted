SELECT set_config('lock_timeout', '5s', true);

-- Utlägg paid back by a verifikat that is already in the books.
-- pg-test: tests/pg/expense-payout-link.pg.test.ts
--
-- A registered utlägg becomes paid when its payout is booked:
-- create_expense_payout_batch posts the verifikat, or the salary run's does.
-- A person who paid several debts back in one transfer and booked it by hand
-- had no way to say so. The books were right, but the claims stayed open, and
-- the only way to close them was a second payout, which books the same money
-- twice.
--
-- link_expense_claims_to_verifikat points the claims at that verifikat. It
-- books nothing: it writes one expense_payout_batches row that names the
-- verifikat, as a salary run's settlement does, and marks the claims paid.
--
-- Which verifikat (expense_payout_link_refusal), for the picker and the link
-- alike:
--   - the company's own, posted, with no storno posted against it;
--   - booked by hand: manual, from a bank row, from an inbox document or
--     imported, or a rättelse of one. A storno of an utlägg debits the same
--     debt account and pays nobody; a salary run and a payout have claims of
--     their own;
--   - it debits each account the claims are owed on (expense_payout_debits,
--     what a payout would have debited) with at least their sum, counted
--     together with the claims already linked to it, so one debit never pays
--     two claims.
--
-- The link follows its verifikat, in the database so that no door is missed
-- (as release_rot_rut_settlement_on_reversal, 20261207063000):
--   - corrected with a storno and a new verifikat: it moves to the new one.
--     correctEntry posts the correction before it marks the original reversed;
--   - reversed or deleted: the claims are unpaid again and the link is gone;
--   - corrected so that it debits less: the links it no longer covers go, the
--     newest first;
--   - a claim's own verifikat is corrected so that the debt is on another
--     account: the link goes if the verifikat does not debit that one;
--   - release_expense_payout_links also takes back a link made by mistake.
-- A verifikat in a locked period is corrected in a later one and stays posted
-- itself, with every record that names it (correctEntry): so the link stays
-- too, as an ordinary payout then does, until it is taken back by hand. The
-- correction counts those claims as its own, so its debit does not pay others.
-- A corrected verifikat, or a storno, that is deleted again leaves the claims
-- open: they can be linked to the original, which then stands again.
--
-- Who may call what: a signed-in session (the Utlägg page, the chat, an
-- approval) and the service role, for the member it names (API keys, MCP), ask
-- for the verdict and link. Only a session lists the candidates and takes a
-- link back. The other functions are the database's own.
--
-- No existing row changes. create_expense_payout_batch, delete_last_voucher
-- and the enforcement triggers (20240101000017) are not redefined.
-- expense_payout_debits is, for claims whose verifikat was corrected before
-- 20261219214500: it now names the account the debt is on, which
-- create_expense_payout_batch writes to the claims before it asks, so a payout
-- books what it did.
--
-- lock_timeout: the triggers take a short lock on journal_entries. If a long
-- transaction holds it, the migration fails after 5 s and is run again.

ALTER TABLE public.expense_payout_batches
  ADD COLUMN linked_entry boolean NOT NULL DEFAULT false,
  ALTER COLUMN cash_account DROP NOT NULL,
  ADD CONSTRAINT expense_payout_batches_cash_account_or_linked CHECK (linked_entry OR cash_account IS NOT NULL);

COMMENT ON COLUMN public.expense_payout_batches.linked_entry IS
  'The claims were linked to a verifikat that was already booked (link_expense_claims_to_verifikat). false: the payout or the salary run booked the verifikat.';
COMMENT ON COLUMN public.expense_payout_batches.cash_account IS
  'The 19xx account the payout credits. NULL for a linked payout, whose verifikat says it.';

CREATE INDEX idx_expense_payout_batches_linked_entry
  ON public.expense_payout_batches (journal_entry_id)
  WHERE linked_entry;

-- ---------------------------------------------------------------------------
-- 1. Which verifikat may have paid the claims
-- ---------------------------------------------------------------------------

-- Who asks: the signed-in user, or for the service role the one it names.
-- NULL unless they are an owner, admin or member of the company, and never for
-- an archived one, which the application does not open either.
CREATE FUNCTION public.expense_payout_link_caller(p_company_id uuid, p_user_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT cm.user_id
    FROM public.company_members cm
    JOIN public.companies c ON c.id = cm.company_id AND c.archived_at IS NULL
   WHERE cm.company_id = p_company_id
     AND cm.user_id = CASE WHEN auth.role() = 'service_role' THEN COALESCE(p_user_id, auth.uid()) ELSE auth.uid() END
     AND cm.role IN ('owner', 'admin', 'member')
$$;

REVOKE ALL ON FUNCTION public.expense_payout_link_caller(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- What a payout of the claims debits: per account, what is owed there, an
-- enskild firma's 2018 as 2013. The body is 20261219214500's, with the account
-- read as align_expense_claims_with_verifikat sets it.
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
    ) owed
   GROUP BY 1
$$;

-- The verifikat, the one it corrects, the one that one corrects, and so on.
CREATE FUNCTION public.expense_payout_link_chain(p_company_id uuid, p_journal_entry_id uuid)
RETURNS TABLE (journal_entry_id uuid, correction_of_id uuid, source_type text)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  WITH RECURSIVE chain AS (
    SELECT je.id, je.correction_of_id, je.source_type
      FROM public.journal_entries je
     WHERE je.id = p_journal_entry_id
       AND je.company_id = p_company_id
    UNION
    SELECT je.id, je.correction_of_id, je.source_type
      FROM chain
      JOIN public.journal_entries je
        ON je.id = chain.correction_of_id
       AND je.company_id = p_company_id
  )
  SELECT chain.id, chain.correction_of_id, chain.source_type FROM chain
$$;

REVOKE ALL ON FUNCTION public.expense_payout_link_chain(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Where the claims, with those already linked to the verifikat or to one it
-- corrects, are owed more than the verifikat debits: one row per account, none
-- when it covers them.
CREATE FUNCTION public.expense_payout_link_shortfall(
  p_company_id       uuid,
  p_claim_ids        uuid[],
  p_journal_entry_id uuid
)
RETURNS TABLE (account_number text, claims_sek numeric, debited_sek numeric)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT owed.account_number, owed.amount_sek, COALESCE(debited.amount_sek, 0)
    FROM public.expense_payout_debits(p_company_id, p_claim_ids || ARRAY(
           SELECT ec.id
             FROM public.expense_payout_link_chain(p_company_id, p_journal_entry_id) chain
             JOIN public.expense_payout_batches b
               ON b.journal_entry_id = chain.journal_entry_id
              AND b.company_id = p_company_id
              AND b.linked_entry
             JOIN public.expense_claims ec
               ON ec.payout_batch_id = b.id
              AND ec.company_id = b.company_id)) owed
    LEFT JOIN (
           SELECT jel.account_number,
                  sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) AS amount_sek
             FROM public.journal_entry_lines jel
            WHERE jel.journal_entry_id = p_journal_entry_id
            GROUP BY jel.account_number) debited
      ON debited.account_number = owed.account_number
   WHERE round(COALESCE(debited.amount_sek, 0), 2) < owed.amount_sek
$$;

REVOKE ALL ON FUNCTION public.expense_payout_link_shortfall(uuid, uuid[], uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Why the verifikat cannot have paid the claims, or NULL when it can.
CREATE FUNCTION public.expense_payout_link_refusal(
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
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM chain) THEN 'ENTRY_NOT_FOUND'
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

REVOKE ALL ON FUNCTION public.expense_payout_link_refusal(uuid, uuid[], uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The verifikat the claims could be linked to, dated from the first receipt on,
-- since that is where the repayment is. The first 100, those that debit exactly
-- the claims' sum before the others and then the newest, and how many there
-- are. The link itself takes one dated earlier too.
--
-- What each verifikat debits is worked out first (MATERIALIZED), so the refusal
-- is asked for those that debit the accounts and not for every verifikat.
--
-- SECURITY DEFINER: it asks the functions above, which a session may not call.
CREATE FUNCTION public.expense_payout_link_candidates(
  p_company_id uuid,
  p_claim_ids  uuid[]
)
RETURNS TABLE (
  journal_entry_id uuid,
  entry_date       date,
  voucher_series   text,
  voucher_number   integer,
  description      text,
  debited_sek      numeric,
  total_count      integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  WITH debited AS MATERIALIZED (
    SELECT je.id, sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) AS amount_sek
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
     WHERE je.company_id = p_company_id
       AND je.status = 'posted'
       AND je.entry_date >= (
             SELECT min(ec.expense_date) FROM public.expense_claims ec
              WHERE ec.company_id = p_company_id AND ec.id = ANY(p_claim_ids))
       AND jel.account_number IN (
             SELECT d.account_number FROM public.expense_payout_debits(p_company_id, p_claim_ids) d)
       AND public.expense_payout_link_caller(p_company_id, NULL) IS NOT NULL
     GROUP BY je.id
    HAVING sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)) > 0
  )
  SELECT je.id, je.entry_date, je.voucher_series, je.voucher_number, je.description,
         debited.amount_sek, (count(*) OVER ())::integer
    FROM debited
    JOIN public.journal_entries je ON je.id = debited.id
   WHERE public.expense_payout_link_refusal(p_company_id, p_claim_ids, debited.id) IS NULL
   ORDER BY debited.amount_sek = (
              SELECT sum(d.amount_sek) FROM public.expense_payout_debits(p_company_id, p_claim_ids) d) DESC,
            je.entry_date DESC, je.voucher_series, je.voucher_number DESC
   LIMIT 100
$$;

REVOKE ALL ON FUNCTION public.expense_payout_link_candidates(uuid, uuid[]) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.expense_payout_link_candidates(uuid, uuid[]) TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. The link
-- ---------------------------------------------------------------------------

-- What the link would do, or why it is refused: { ok, code, details }. It
-- writes nothing, so it is also the dry run and the preview of a staged
-- proposal. The claims' rules are create_expense_payout_batch's: registered,
-- one person's, on no payslip and in no bank payment. As in
-- create_expense_payout_payment_order, their own verifikat must stand: nothing
-- is owed on a reversed one.
--
-- SECURITY DEFINER, as create_expense_payout_batch: it asks functions a
-- session may not call, and checks the membership itself.
CREATE FUNCTION public.expense_payout_link_verdict(
  p_company_id       uuid,
  p_claim_ids        uuid[],
  p_journal_entry_id uuid,
  p_user_id          uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_ids           uuid[] := ARRAY(SELECT DISTINCT x FROM unnest(p_claim_ids) AS x WHERE x IS NOT NULL);
  v_claim         record;
  v_count         integer := 0;
  v_claimant_key  text;
  v_claimant_name text;
  v_total         numeric(15,2) := 0;
  v_payslip       record;
  v_payment       uuid;
  v_refusal       text;
  v_entry         record;
BEGIN
  IF public.expense_payout_link_caller(p_company_id, p_user_id) IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;
  IF cardinality(v_ids) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_CLAIMS');
  END IF;

  FOR v_claim IN
    SELECT ec.id, ec.status, ec.claimant_name, ec.amount_sek, ec.journal_entry_id,
           COALESCE(ec.employee_id::text, 'name:' || lower(btrim(ec.claimant_name))) AS claimant_key
      FROM public.expense_claims ec
     WHERE ec.id = ANY(v_ids)
       AND ec.company_id = p_company_id
     ORDER BY ec.id
  LOOP
    v_count := v_count + 1;
    IF v_claim.status <> 'registered' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_PAID',
        'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    IF EXISTS (SELECT 1 FROM public.journal_entries je
                WHERE je.id = v_claim.journal_entry_id
                  AND je.company_id = p_company_id
                  AND je.status <> 'posted') THEN
      RETURN jsonb_build_object('ok', false, 'code', 'CLAIMS_NOT_FOUND',
        'details', jsonb_build_object('claim_id', v_claim.id));
    END IF;
    SELECT sr.id, sr.status INTO v_payslip
      FROM public.salary_line_items sli
      JOIN public.salary_run_employees sre ON sre.id = sli.salary_run_employee_id
      JOIN public.salary_runs sr ON sr.id = sre.salary_run_id
     WHERE sli.source_expense_claim_id = v_claim.id
       AND sli.company_id = p_company_id
     LIMIT 1;
    IF v_payslip.id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ON_PAYSLIP',
        'details', jsonb_build_object('claim_id', v_claim.id, 'salary_run_id', v_payslip.id, 'salary_run_status', v_payslip.status));
    END IF;
    v_payment := public.expense_claim_live_bank_payment(p_company_id, v_claim.id);
    IF v_payment IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'IN_BANK_PAYMENT',
        'details', jsonb_build_object('claim_id', v_claim.id, 'payment_order_id', v_payment));
    END IF;
    IF v_claimant_key IS NULL THEN
      v_claimant_key := v_claim.claimant_key;
      v_claimant_name := v_claim.claimant_name;
    ELSIF v_claimant_key <> v_claim.claimant_key THEN
      RETURN jsonb_build_object('ok', false, 'code', 'MIXED_CLAIMANTS');
    END IF;
    v_total := v_total + v_claim.amount_sek;
  END LOOP;
  IF v_count <> cardinality(v_ids) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CLAIMS_NOT_FOUND');
  END IF;

  v_refusal := public.expense_payout_link_refusal(p_company_id, v_ids, p_journal_entry_id);
  IF v_refusal IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', v_refusal, 'details', jsonb_build_object(
      'journal_entry_id', p_journal_entry_id,
      'accounts', CASE WHEN v_refusal = 'ENTRY_TOO_SMALL' THEN (
        SELECT jsonb_agg(to_jsonb(s) ORDER BY s.account_number)
          FROM public.expense_payout_link_shortfall(p_company_id, v_ids, p_journal_entry_id) s) END));
  END IF;

  SELECT je.entry_date, je.voucher_series, je.voucher_number, je.description INTO v_entry
    FROM public.journal_entries je
   WHERE je.id = p_journal_entry_id
     AND je.company_id = p_company_id;
  RETURN jsonb_build_object(
    'ok', true,
    'journal_entry_id', p_journal_entry_id,
    'voucher_series', v_entry.voucher_series,
    'voucher_number', v_entry.voucher_number,
    'entry_date', v_entry.entry_date,
    'description', v_entry.description,
    'claimant_name', v_claimant_name,
    'total_sek', v_total,
    'claim_count', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_link_verdict(uuid, uuid[], uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expense_payout_link_verdict(uuid, uuid[], uuid, uuid) TO authenticated, service_role;

-- The link: the verdict, asked again with the verifikat, those it corrects and
-- the claims locked, so a second link to any of them, a storno of one or a
-- payout of the same claims waits and sees this one. The verifikat come first,
-- as a storno locks its verifikat before the claims it lets go.
CREATE FUNCTION public.link_expense_claims_to_verifikat(
  p_company_id       uuid,
  p_claim_ids        uuid[],
  p_journal_entry_id uuid,
  p_user_id          uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_caller   uuid := public.expense_payout_link_caller(p_company_id, p_user_id);
  v_verdict  jsonb;
  v_batch_id uuid;
BEGIN
  IF v_caller IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
  END IF;
  PERFORM 1
     FROM public.journal_entries je
    WHERE je.id IN (
            SELECT chain.journal_entry_id
              FROM public.expense_payout_link_chain(p_company_id, p_journal_entry_id) chain)
      AND je.company_id = p_company_id
    ORDER BY je.id
      FOR NO KEY UPDATE;
  PERFORM 1
     FROM public.expense_claims ec
    WHERE ec.id = ANY(p_claim_ids)
      AND ec.company_id = p_company_id
    ORDER BY ec.id
      FOR UPDATE;

  v_verdict := public.expense_payout_link_verdict(p_company_id, p_claim_ids, p_journal_entry_id, p_user_id);
  IF NOT (v_verdict ->> 'ok')::boolean THEN
    RETURN v_verdict;
  END IF;
  -- The accounts as the verdict read them, which the claims and the payout keep.
  PERFORM public.align_expense_claims_with_verifikat(p_company_id, p_claim_ids);

  -- One person's claims (the verdict), so one employee_id or none.
  INSERT INTO public.expense_payout_batches
    (company_id, user_id, employee_id, claimant_name, payout_date, liability_account, total_sek, journal_entry_id, linked_entry)
  SELECT p_company_id, v_caller, min(ec.employee_id::text)::uuid, v_verdict ->> 'claimant_name', (v_verdict ->> 'entry_date')::date,
         CASE WHEN count(DISTINCT ec.liability_account) = 1 THEN min(ec.liability_account) END,
         sum(ec.amount_sek), p_journal_entry_id, true
    FROM public.expense_claims ec
   WHERE ec.id = ANY(p_claim_ids)
     AND ec.company_id = p_company_id
  RETURNING id INTO v_batch_id;

  UPDATE public.expense_claims
     SET status = 'paid', payout_batch_id = v_batch_id
   WHERE id = ANY(p_claim_ids)
     AND company_id = p_company_id;

  RETURN v_verdict || jsonb_build_object('batch_id', v_batch_id);
END;
$$;

REVOKE ALL ON FUNCTION public.link_expense_claims_to_verifikat(uuid, uuid[], uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.link_expense_claims_to_verifikat(uuid, uuid[], uuid, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.link_expense_claims_to_verifikat(uuid, uuid[], uuid, uuid) IS
  'Marks one person''s registered expense claims paid by a verifikat that is already booked. Books nothing.';

-- ---------------------------------------------------------------------------
-- 3. The link is taken back, or follows its verifikat
-- ---------------------------------------------------------------------------

-- The claims are registered again and the link goes, since it booked nothing.
-- Answers how many claims. A payout that booked its own verifikat, and a
-- salary run's, are left alone. The links are locked before the claims, as
-- move_expense_payout_links does.
--
-- SECURITY INVOKER: the caller writes under its own rights (owner, admin or
-- member of the company).
CREATE FUNCTION public.release_expense_payout_links(p_company_id uuid, p_batch_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_released integer;
BEGIN
  PERFORM 1
     FROM public.expense_payout_batches b
    WHERE b.id = ANY(p_batch_ids)
      AND b.company_id = p_company_id
      AND b.linked_entry
    ORDER BY b.id
      FOR UPDATE;

  UPDATE public.expense_claims ec
     SET status = 'registered',
         payout_batch_id = NULL
    FROM public.expense_payout_batches b
   WHERE b.id = ANY(p_batch_ids)
     AND b.company_id = p_company_id
     AND b.linked_entry
     AND ec.payout_batch_id = b.id
     AND ec.company_id = p_company_id;
  GET DIAGNOSTICS v_released = ROW_COUNT;

  DELETE FROM public.expense_payout_batches b
   WHERE b.id = ANY(p_batch_ids)
     AND b.company_id = p_company_id
     AND b.linked_entry;
  RETURN v_released;
END;
$$;

REVOKE ALL ON FUNCTION public.release_expense_payout_links(uuid, uuid[]) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.release_expense_payout_links(uuid, uuid[]) TO authenticated;

COMMENT ON FUNCTION public.release_expense_payout_links(uuid, uuid[]) IS
  'Takes back links made by link_expense_claims_to_verifikat: the claims are unpaid again and the verifikat is not touched.';

-- The links of a verifikat, now that p_to_entry_id books what it booked: they
-- go there, and those it does not cover are released, the newest first. NULL:
-- nothing books it, and all of them are.
CREATE FUNCTION public.move_expense_payout_links(p_company_id uuid, p_from_entry_id uuid, p_to_entry_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path TO ''
AS $$
DECLARE
  v_batch_ids uuid[] := ARRAY(
    SELECT b.id
      FROM public.expense_payout_batches b
     WHERE b.journal_entry_id = p_from_entry_id
       AND b.company_id = p_company_id
       AND b.linked_entry);
  v_uncovered uuid;
BEGIN
  IF cardinality(v_batch_ids) = 0 THEN
    RETURN;
  END IF;
  IF p_to_entry_id IS NULL THEN
    PERFORM public.release_expense_payout_links(p_company_id, v_batch_ids);
    RETURN;
  END IF;

  UPDATE public.expense_payout_batches b
     SET journal_entry_id = je.id,
         payout_date = je.entry_date
    FROM public.journal_entries je
   WHERE b.id = ANY(v_batch_ids)
     AND je.id = p_to_entry_id
     AND je.company_id = p_company_id;
  LOOP
    SELECT b.id INTO v_uncovered
      FROM public.expense_payout_batches b
     WHERE b.id = ANY(v_batch_ids)
       AND EXISTS (
             SELECT 1
               FROM public.expense_payout_debits(p_company_id, ARRAY(
                      SELECT ec.id FROM public.expense_claims ec
                       WHERE ec.payout_batch_id = b.id AND ec.company_id = p_company_id)) owed
               JOIN public.expense_payout_link_shortfall(p_company_id, '{}'::uuid[], p_to_entry_id) short
                 ON short.account_number = owed.account_number)
     ORDER BY b.created_at DESC, b.id
     LIMIT 1;
    EXIT WHEN NOT FOUND;
    PERFORM public.release_expense_payout_links(p_company_id, ARRAY[v_uncovered]);
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.move_expense_payout_links(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The verifikat no longer stands: its links go to the rättelse posted in its
-- place, if there is one.
--
-- SECURITY DEFINER, as the four below: the links follow from the verifikat
-- alone, and row level security must not hide one.
CREATE FUNCTION public.expense_payout_links_follow_reversal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM public.move_expense_payout_links(NEW.company_id, NEW.id, (
    SELECT je.id
      FROM public.journal_entries je
     WHERE je.correction_of_id = NEW.id
       AND je.company_id = NEW.company_id
       AND je.status = 'posted'
     ORDER BY je.created_at DESC, je.id DESC
     LIMIT 1));
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_links_follow_reversal() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_payout_links_follow_reversal
  AFTER UPDATE OF status ON public.journal_entries
  FOR EACH ROW
  WHEN (OLD.status = 'posted' AND NEW.status <> 'posted')
  EXECUTE FUNCTION public.expense_payout_links_follow_reversal();

-- Its lines are corrected in place (correct_entry_lines_inline logs it once
-- the new lines stand).
CREATE FUNCTION public.expense_payout_links_follow_line_rattelse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM public.move_expense_payout_links(NEW.company_id, NEW.journal_entry_id, NEW.journal_entry_id);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_links_follow_line_rattelse() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_payout_links_follow_line_rattelse
  AFTER INSERT ON public.journal_entry_rattelse_log
  FOR EACH ROW
  WHEN (NEW.rattelse_type = 'lines')
  EXECUTE FUNCTION public.expense_payout_links_follow_line_rattelse();

-- Its date is corrected in place (correct_entry_metadata): the payout's is.
CREATE FUNCTION public.expense_payout_links_follow_date()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  UPDATE public.expense_payout_batches b
     SET payout_date = NEW.entry_date
   WHERE b.journal_entry_id = NEW.id
     AND b.company_id = NEW.company_id
     AND b.linked_entry;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_links_follow_date() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_payout_links_follow_date
  AFTER UPDATE OF entry_date ON public.journal_entries
  FOR EACH ROW
  WHEN (NEW.status = 'posted' AND NEW.entry_date IS DISTINCT FROM OLD.entry_date)
  EXECUTE FUNCTION public.expense_payout_links_follow_date();

-- The claim's own verifikat is corrected and the debt is on another account
-- (expense_claim_follows_line_rattelse, expense_claim_follows_new_entry): the
-- verifikat it is linked to must debit that one. That verifikat is locked, as
-- a link does, so the same debit is not given to another claim meanwhile, and
-- read again once it is: a rättelse posted meanwhile has taken the link over.
CREATE FUNCTION public.expense_payout_link_follows_claim_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_entry_id uuid;
BEGIN
  PERFORM 1
     FROM public.journal_entries je
    WHERE je.id = (
            SELECT b.journal_entry_id
              FROM public.expense_payout_batches b
             WHERE b.id = NEW.payout_batch_id
               AND b.company_id = NEW.company_id
               AND b.linked_entry)
      AND je.company_id = NEW.company_id
      FOR NO KEY UPDATE;
  SELECT b.journal_entry_id INTO v_entry_id
    FROM public.expense_payout_batches b
   WHERE b.id = NEW.payout_batch_id
     AND b.company_id = NEW.company_id
     AND b.linked_entry;
  PERFORM public.move_expense_payout_links(NEW.company_id, v_entry_id, v_entry_id);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_link_follows_claim_account() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_payout_link_follows_claim_account
  AFTER UPDATE OF liability_account, journal_entry_id ON public.expense_claims
  FOR EACH ROW
  WHEN (NEW.payout_batch_id IS NOT NULL AND NEW.liability_account IS DISTINCT FROM OLD.liability_account)
  EXECUTE FUNCTION public.expense_payout_link_follows_claim_account();

-- The verifikat is deleted: the foreign key clears the pointer.
CREATE FUNCTION public.expense_payout_link_entry_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM public.release_expense_payout_links(NEW.company_id, ARRAY[NEW.id]);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.expense_payout_link_entry_deleted() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER expense_payout_link_entry_deleted
  AFTER UPDATE OF journal_entry_id ON public.expense_payout_batches
  FOR EACH ROW
  WHEN (NEW.linked_entry AND NEW.journal_entry_id IS NULL)
  EXECUTE FUNCTION public.expense_payout_link_entry_deleted();

NOTIFY pgrst, 'reload schema';
