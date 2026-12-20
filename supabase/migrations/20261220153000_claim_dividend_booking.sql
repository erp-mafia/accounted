-- A dividend is booked together with its split per holder.
-- pg-test: tests/pg/capital-events.pg.test.ts
--
-- bookDividend (lib/bolaget/capital/dividends.ts) refreshed the split (a
-- delete, then one insert per holder) and only then claimed the dividend
-- (decided to booked), each call committed on its own. Of two approvals at
-- once, one could clear the split the other had just written and then be
-- refused by dividend_distributions_guard when it wrote its own, the other
-- having claimed the dividend in between. The dividend then stood booked
-- with no recipients, KU31 and K10 had no amount for anyone, and the guard
-- refused to add them afterwards.
--
-- claim_dividend_booking does both in one transaction, with the dividend's
-- row locked first: a second call waits for the lock, finds the dividend no
-- longer decided, changes nothing and answers false. A split that is empty or
-- does not add up to the total is refused, whoever calls. The lock is the one
-- the update takes (NO KEY): a FOR UPDATE would also hold back the foreign key
-- check of a split being recorded beside it, and the two could deadlock. The
-- guards of 20261030020000 and 20261130161100 are as they were and run
-- inside it.
--
-- Runs as the caller: the row security, the writer role and the guards of
-- both tables decide, as they did for the separate calls.
CREATE OR REPLACE FUNCTION public.claim_dividend_booking(
  p_company_id uuid,
  p_dividend_id uuid,
  p_source_account text,
  p_total_amount numeric,
  p_prudence_confirmed boolean,
  p_equity_check jsonb,
  p_distributions jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1
    FROM public.dividends
   WHERE id = p_dividend_id
     AND company_id = p_company_id
     AND status = 'decided'
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  DELETE FROM public.dividend_distributions
   WHERE dividend_id = p_dividend_id
     AND company_id = p_company_id;
  INSERT INTO public.dividend_distributions (company_id, dividend_id, party_id, share_count, amount, by_class)
  SELECT p_company_id, p_dividend_id, holder.party_id, holder.share_count, holder.amount, holder.by_class
    FROM jsonb_to_recordset(p_distributions) AS holder (party_id uuid, share_count bigint, amount numeric, by_class jsonb);
  IF (SELECT sum(amount)
        FROM public.dividend_distributions
       WHERE dividend_id = p_dividend_id
         AND company_id = p_company_id) IS DISTINCT FROM p_total_amount THEN
    RAISE EXCEPTION 'DIVIDEND_SPLIT_MISMATCH: the split does not add up to the dividend total'
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.dividends
     SET status = 'booked',
         source_account = p_source_account,
         total_amount = p_total_amount,
         prudence_confirmed = p_prudence_confirmed,
         equity_check = p_equity_check
   WHERE id = p_dividend_id
     AND company_id = p_company_id;
  -- Each statement reads who the caller is anew: one who lost the company since
  -- the lock updates no row. The split goes back with it, and nothing is posted.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DIVIDEND_NOT_CLAIMED: the caller may no longer write this dividend'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN true;
END;
$$;

COMMENT ON FUNCTION public.claim_dividend_booking(uuid, uuid, text, numeric, boolean, jsonb, jsonb) IS
  'Replaces a decided dividend''s split per holder and moves the dividend to booked, in one transaction. False, with nothing changed, when the dividend is no longer decided.';

REVOKE ALL ON FUNCTION public.claim_dividend_booking(uuid, uuid, text, numeric, boolean, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_dividend_booking(uuid, uuid, text, numeric, boolean, jsonb, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
