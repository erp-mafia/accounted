-- A payout of utlägg asks about an older verifikat that already repaid the sum.
-- pg-test: tests/pg/expense-payout-already-booked.pg.test.ts
--
-- Every door that books a payout of utlägg asks whether the transfer is in the
-- books already (src/lib/expenses/payout-duplicate.ts), and looks a few days
-- around it. A repayment booked by hand longer ago was not asked about, so a
-- claim that had stayed open could be paid a second time.
--
-- expense_payout_already_booked answers with the first verifikat since the
-- last purchase that debits exactly what the claims are owed. The person links
-- the claims to it (link_expense_claims_to_verifikat), or says that it is
-- another payment. It is a question and never a stop, so it is kept rare:
--   - exactly the sum, on each account the claims are owed on;
--   - money left a bank account with it. A debt that is moved to another
--     account, or set off, is no transfer;
--   - the claims can be linked to it (expense_payout_link_refusal): booked by
--     hand, standing, and not taken by claims already linked to it. A payout
--     or a salary that Accounted booked has claims of its own;
--   - dated from the last purchase on. With the same amount every month, last
--     month's repayment came before this month's purchase;
--   - its text does not name another claimant, since several people can be owed
--     on one account. Two employees are told apart by who they are. Anybody else
--     has only a name, and only a whole one counts: an owner's claims can stand
--     under "Ägare" and under the owner's name, and that is one person.
-- A payout that books a bank row is that row's transfer: the verifikat then
-- credits the row's own account with exactly the sum, and has no row itself.
--
-- It only reads. The picker's list (expense_payout_link_candidates) is as it was.

CREATE FUNCTION public.expense_payout_already_booked(
  p_company_id   uuid,
  p_claim_ids    uuid[],
  p_payout_date  date,
  p_cash_account text DEFAULT NULL,
  p_user_id      uuid DEFAULT NULL
)
RETURNS TABLE (
  journal_entry_id uuid,
  entry_date       date,
  voucher_series   text,
  voucher_number   integer,
  description      text,
  amount_sek       numeric
)
LANGUAGE sql
STABLE
-- It asks functions a session may not call, and checks the membership itself.
SECURITY DEFINER
SET search_path TO ''
AS $$
  WITH owed AS MATERIALIZED (
    SELECT d.account_number, round(d.amount_sek, 2) AS amount_sek
      FROM public.expense_payout_debits(p_company_id, p_claim_ids) d
     WHERE public.expense_payout_link_caller(p_company_id, p_user_id) IS NOT NULL
  ), total AS (
    SELECT sum(owed.amount_sek) AS amount_sek, count(*) AS accounts FROM owed
  ), claimants AS MATERIALIZED (
    SELECT DISTINCT ec.id = ANY(p_claim_ids) AS repaid, ec.employee_id,
           array_remove(regexp_split_to_array(lower(ec.claimant_name), '[^[:alnum:]]+'), '') AS name
      FROM public.expense_claims ec
     WHERE ec.company_id = p_company_id
  ), others AS MATERIALIZED (
    SELECT DISTINCT other.name
      FROM claimants other
     WHERE cardinality(other.name) > 1
       AND NOT EXISTS (
             SELECT 1 FROM claimants person
              WHERE person.repaid
                AND CASE WHEN person.employee_id IS NOT NULL AND other.employee_id IS NOT NULL
                      THEN person.employee_id = other.employee_id
                      ELSE cardinality(person.name) < 2 OR person.name @> other.name END)
  ), debited AS MATERIALIZED (
    SELECT je.id, jel.account_number,
           round(sum(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 2) AS amount_sek
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
     WHERE je.company_id = p_company_id
       AND je.status = 'posted'
       AND je.entry_date >= (
             SELECT max(ec.expense_date) FROM public.expense_claims ec
              WHERE ec.company_id = p_company_id AND ec.id = ANY(p_claim_ids))
       -- As far ahead as the check of the days around a transfer looks.
       AND je.entry_date <= p_payout_date + 7
       AND jel.account_number IN (SELECT owed.account_number FROM owed)
     GROUP BY je.id, jel.account_number
  )
  SELECT je.id, je.entry_date, je.voucher_series, je.voucher_number, je.description, total.amount_sek
    FROM public.journal_entries je
   CROSS JOIN total
   CROSS JOIN LATERAL (
          SELECT array_remove(regexp_split_to_array(lower(COALESCE(je.description, '')), '[^[:alnum:]]+'), '') AS words) said
   WHERE je.id IN (
           SELECT debited.id
             FROM debited
             JOIN owed ON owed.account_number = debited.account_number AND owed.amount_sek = debited.amount_sek
            GROUP BY debited.id
           HAVING count(*) = (SELECT total.accounts FROM total))
     AND EXISTS (
           SELECT 1
             FROM public.journal_entry_lines jel
            WHERE jel.journal_entry_id = je.id
              AND CASE WHEN p_cash_account IS NULL THEN jel.account_number ~ '^19[0-9]{2}$' ELSE jel.account_number = p_cash_account END
           HAVING CASE WHEN p_cash_account IS NULL
                    THEN round(sum(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)), 2) >= total.amount_sek
                    ELSE round(sum(COALESCE(jel.credit_amount, 0) - COALESCE(jel.debit_amount, 0)), 2) = total.amount_sek END)
     AND (p_cash_account IS NULL
          OR (NOT EXISTS (
                SELECT 1 FROM public.transactions t
                 WHERE t.journal_entry_id = je.id AND t.company_id = p_company_id)
              AND NOT EXISTS (
                SELECT 1 FROM public.transaction_voucher_links l
                 WHERE l.journal_entry_id = je.id AND l.company_id = p_company_id AND l.role = 'bank_line')))
     AND (NOT EXISTS (SELECT 1 FROM others WHERE said.words @> others.name)
          OR EXISTS (SELECT 1 FROM claimants WHERE claimants.repaid AND said.words @> claimants.name))
     AND public.expense_payout_link_refusal(p_company_id, p_claim_ids, je.id) IS NULL
   ORDER BY je.entry_date, je.voucher_series, je.voucher_number, je.id
   LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.expense_payout_already_booked(uuid, uuid[], date, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expense_payout_already_booked(uuid, uuid[], date, text, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.expense_payout_already_booked(uuid, uuid[], date, text, uuid) IS
  'The first posted verifikat, if any, that since the last purchase has repaid exactly what the given expense claims are owed and that they could be linked to. p_cash_account: the account of the bank row the payout would book. Writes nothing.';

NOTIFY pgrst, 'reload schema';
