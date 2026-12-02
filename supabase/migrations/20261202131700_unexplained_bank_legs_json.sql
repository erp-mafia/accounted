-- get_unexplained_bank_legs answers one row per bank leg, and PostgREST cuts
-- every answer at 1000 rows without an error. Over a wide window (the
-- migration-coverage marker scans a whole imported period across the bank
-- range 1910-1949) the covering-set search (detectExplainingVoucherSets in
-- lib/invoices/duplicate-payment-detection.ts) therefore saw an arbitrary
-- 1000 of the legs, ordered by line id, and missed sets the ledger explains.
--
-- Paging the function with .range() is no way out: it is plpgsql, so
-- PostgREST runs its whole scan again for every page and keeps 1000 rows of
-- each run (the reconciliation candidate lists learned this the hard way, see
-- readCandidateLines in lib/reconciliation/bank-reconciliation.ts). This
-- wrapper answers the same rows, in the same order, as one jsonb array: one
-- run, one row, nothing for PostgREST to cut.
--
-- SECURITY INVOKER like the function it wraps: RLS scopes every read, and the
-- wrapped function names the company in every read. Same grants.

CREATE OR REPLACE FUNCTION public.get_unexplained_bank_legs_json(
  p_company_id uuid,
  p_account_number text,
  p_low date,
  p_high date,
  p_own_transaction_ids uuid[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'journal_entry_id', l.journal_entry_id,
        'entry_date', l.entry_date,
        'description', l.description,
        'voucher_series', l.voucher_series,
        'voucher_number', l.voucher_number,
        'status', l.status,
        'source_type', l.source_type,
        'account_number', l.account_number,
        'debit_amount', l.debit_amount,
        'credit_amount', l.credit_amount
      )
      -- The function's own order (line id): the detector keeps the first of
      -- two equal legs of one verifikat on two accounts.
      ORDER BY l.ord
    ),
    '[]'::jsonb
  )
  FROM public.get_unexplained_bank_legs(p_company_id, p_account_number, p_low, p_high, p_own_transaction_ids)
    WITH ORDINALITY AS l(
      journal_entry_id, entry_date, description, voucher_series, voucher_number,
      status, source_type, account_number, debit_amount, credit_amount, ord
    )
$$;

REVOKE ALL ON FUNCTION public.get_unexplained_bank_legs_json(uuid, text, date, date, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_unexplained_bank_legs_json(uuid, text, date, date, uuid[]) TO authenticated, service_role;
