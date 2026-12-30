-- An utlägg's amount follows its verifikat when the verifikat is corrected.
--
-- 20261219214500 let the claim's debt ACCOUNT follow a correction, and looked
-- for the account that carries the claim's own amount. A correction to another
-- AMOUNT therefore matched nothing: the claim kept the old amount, and the
-- payout paid the person that and debited the debt account with it, so the
-- account was left with the difference. Nothing in the app edits a claim's
-- amount, so the only way out was to remove it and register it again.
--
-- Two moments: a line rättelse on the claim's verifikat, and the claim moving
-- to the verifikat that corrects its own, or back when that correction is
-- deleted. The claim is then owed what its verifikat credits. As before nothing is guessed. The claim keeps its
-- amount unless every one of these holds:
--   - it is registered, and the only claim on the verifikat;
--   - exactly one debt account (28xx, or 2018) has a net credit there;
--   - no payslip line carries it and no bank payment holds it: both copied
--     the amount, and a bank payment is already on its way;
--   - an attested claim only follows downwards, since what was attested was
--     the amount that stood then. One not attested yet is attested on the
--     amount it has when that is asked.
--
-- vat_sek follows with it, as the net debit on 2641: the claim's moms is part
-- of its amount. The amount in the receipt's own currency and its rate stay
-- what the receipt says.
--
-- No claim is changed by this migration.
--
-- pg-test: covered-by tests/pg/expense-claim-follows-verifikat.pg.test.ts

-- What the claim's verifikat says it is owed, when that differs from the
-- claim and may be taken over. No row otherwise.
CREATE FUNCTION public.expense_claim_corrected_debt(
  p_claim    public.expense_claims,
  p_entry_id uuid
)
RETURNS TABLE (liability_account text, amount_sek numeric, vat_sek numeric)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  WITH debt AS (
    SELECT jel.account_number,
           round(sum(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)), 2) AS owed
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
     WHERE je.id = p_entry_id
       AND je.company_id = (p_claim).company_id
       AND je.status = 'posted'
       AND (jel.account_number = '2018' OR jel.account_number ~ '^28[0-9]{2}$')
     GROUP BY jel.account_number
    HAVING round(sum(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)), 2) <> 0
  ), single AS (
    SELECT min(d.account_number) AS account_number, min(d.owed) AS owed
      FROM debt d
    HAVING count(*) = 1 AND min(d.owed) > 0
  ), moms AS (
    SELECT GREATEST(round(COALESCE(sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0), 2), 0) AS vat
      FROM public.journal_entry_lines jel
     WHERE jel.journal_entry_id = p_entry_id
       AND jel.account_number = '2641'
  )
  SELECT s.account_number, s.owed, CASE WHEN m.vat < s.owed THEN m.vat ELSE 0 END
    FROM single s CROSS JOIN moms m
   WHERE s.owed <> round((p_claim).amount_sek, 2)
     AND (p_claim).status = 'registered'
     AND NOT EXISTS (
       SELECT 1 FROM public.expense_claims other
        WHERE other.company_id = (p_claim).company_id
          AND other.journal_entry_id = p_entry_id
          AND other.id <> (p_claim).id)
     AND NOT EXISTS (
       SELECT 1 FROM public.salary_line_items sli
        WHERE sli.source_expense_claim_id = (p_claim).id
          AND sli.company_id = (p_claim).company_id)
     AND public.expense_claim_live_bank_payment((p_claim).company_id, (p_claim).id) IS NULL
     AND (s.owed < (p_claim).amount_sek
          OR NOT EXISTS (
            SELECT 1 FROM public.expense_claim_attestations att
             WHERE att.expense_claim_id = (p_claim).id
               AND att.company_id = (p_claim).company_id
               AND att.decision = 'approved'))
$$;

REVOKE ALL ON FUNCTION public.expense_claim_corrected_debt(public.expense_claims, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expense_claim_corrected_debt(public.expense_claims, uuid) TO service_role;

COMMENT ON FUNCTION public.expense_claim_corrected_debt(public.expense_claims, uuid) IS
  'The account, amount and moms a corrected verifikat says an expense claim is owed, or no row when the claim already says so or may not take it over (20261230011500).';

-- Restated from 20261219214500: the amount is asked first, the account after.
CREATE OR REPLACE FUNCTION public.expense_claim_follows_new_entry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_debt record;
BEGIN
  -- Only a correction says a new amount: the claim moves to the verifikat that
  -- corrects its own, or back when that correction is deleted. A session may
  -- write journal_entry_id and may not write amount_sek
  -- (guard_expense_claim_attest_facts), so any other verifikat leaves the amount.
  SELECT d.* INTO v_debt
    FROM public.expense_claim_corrected_debt(NEW, NEW.journal_entry_id) d
   WHERE EXISTS (
     SELECT 1 FROM public.journal_entries je
      WHERE je.company_id = NEW.company_id
        AND ((je.id = NEW.journal_entry_id AND je.correction_of_id = OLD.journal_entry_id)
          OR (je.id = OLD.journal_entry_id AND je.correction_of_id = NEW.journal_entry_id)));
  IF FOUND THEN
    NEW.liability_account := v_debt.liability_account;
    NEW.amount_sek := v_debt.amount_sek;
    NEW.vat_sek := v_debt.vat_sek;
    RETURN NEW;
  END IF;
  NEW.liability_account := COALESCE(
    public.expense_claim_debt_account_of_entry(NEW.company_id, NEW.journal_entry_id, NEW.amount_sek),
    NEW.liability_account);
  RETURN NEW;
END;
$$;

-- Restated from 20261219214500: the amount first. align_expense_claims_with_verifikat
-- keeps to the account, since the payout calls it after it has added up the claims.
CREATE OR REPLACE FUNCTION public.expense_claim_follows_line_rattelse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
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
