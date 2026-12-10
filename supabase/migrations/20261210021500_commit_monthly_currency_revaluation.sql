-- The monthly currency revaluation and its återföring are posted together,
-- once per month end.
--
-- executeMonthlyCurrencyRevaluation (src/lib/bookkeeping/currency-revaluation-monthly.ts)
-- values the open foreign-currency invoices at a month end inside the
-- financial year and turns the valuation back on the next day. It posted the
-- revaluation, then reversed it with a storno in a second request: the
-- återföring read "Makulering:" and marked the revaluation reversed, as if it
-- had been an error, a failure between the two left the revaluation standing
-- with nothing to turn it back, and its existence check was a read before the
-- write, so two requests for one month end each posted a pair.
--
-- The återföring is an ordinary verifikat now, drafted by the app with every
-- line of the revaluation on the opposite side and naming the revaluation in
-- source_id, the shape of the balansdag revaluation's återföring
-- (syncCurrencyRevaluationReversals). A month end's revaluation is a
-- periodbokslut post, not an error: BFNAR 2013:2, kommentaren till punkt 2.19,
-- lets a company book the posts of a periodbokslut under the rules for
-- löpande bokföring, and a rättelse (BFL 5 kap. 5 §, BFNAR 2013:2 punkt
-- 2.17-2.18) is the correction of a bokföringspost that was wrong.
--
-- commit_monthly_currency_revaluation posts the two drafts in one
-- transaction. It takes the company lock commit_journal_entry takes first
-- (lock_cash_account_company, which also refuses a caller that may not write
-- the company), so a second request for the same month end waits for the
-- first and then reads its pair: the claim is the read under that lock, in
-- the transaction that posts. Both voucher numbers are drawn by
-- commit_journal_entry; a refusal or a failure at either commit rolls both
-- back, so no number is drawn for a pair that is not posted. The enforcement
-- triggers and the voucher numbering are untouched. The generic commit
-- refuses these drafts (commitEntry in src/lib/bookkeeping/engine.ts), so a
-- draft left behind by a run that was killed is never posted alone.
--
-- The month end counts as booked while any half of its pair stands. A pair
-- stornoed whole, the revaluation and its återföring, leaves it free to be
-- booked again; the app stornoes a half left alone first
-- (stornoMonthEndHalvesLeftStanding in src/lib/bookkeeping/currency-revaluation.ts).
--
-- pg-test: tests/pg/commit-monthly-currency-revaluation.pg.test.ts

CREATE FUNCTION public.commit_monthly_currency_revaluation(
  p_company_id uuid,
  p_revaluation_entry_id uuid,
  p_reversal_entry_id uuid,
  p_commit_method text DEFAULT NULL,
  p_actor_type text DEFAULT NULL,
  p_actor_label text DEFAULT NULL
)
RETURNS TABLE(revaluation_voucher_number integer, reversal_voucher_number integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_fiscal_period_id uuid;
  v_month_end date;
  v_period_start date;
  v_period_end date;
  v_period_closed boolean;
  v_period_locked_at timestamptz;
  v_company_lock_date date;
  v_revaluation_number integer;
  v_reversal_number integer;
BEGIN
  -- First, as in commit_journal_entry: the company lock, which refuses a
  -- caller that may not write the company (42501) before anything is read.
  PERFORM public.lock_cash_account_company(p_company_id);

  -- The revaluation: a currency_revaluation draft of this company that turns
  -- nothing back itself. Locked from here: commit_journal_entry takes the
  -- same lock and checks the status again.
  SELECT je.fiscal_period_id, je.entry_date
    INTO v_fiscal_period_id, v_month_end
    FROM public.journal_entries je
   WHERE je.id = p_revaluation_entry_id
     AND je.company_id = p_company_id
     AND je.status = 'draft'
     AND je.source_type = 'currency_revaluation'
     AND je.source_id IS NULL
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Valid currency revaluation draft not found: %', p_revaluation_entry_id
      USING ERRCODE = '22023';
  END IF;

  -- A month end inside the financial year, before its balansdag: the
  -- balansdag is valued by the year-end close and stands (ÅRL 4 kap. 13 §).
  SELECT fp.period_start, fp.period_end, fp.is_closed, fp.locked_at
    INTO v_period_start, v_period_end, v_period_closed, v_period_locked_at
    FROM public.fiscal_periods fp
   WHERE fp.id = v_fiscal_period_id
     AND fp.company_id = p_company_id;

  IF NOT FOUND
     OR extract(day FROM v_month_end + 1) <> 1
     OR v_month_end < v_period_start
     OR v_month_end >= v_period_end THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_DATE_INVALID'
      USING ERRCODE = '22023';
  END IF;

  -- The locks, checked here as well as by the triggers: the company lock
  -- date is read by its trigger only when a verifikat is inserted or
  -- redated, not when a draft is posted. The återföring is dated after the
  -- revaluation, so a lock date that spares the revaluation spares it too.
  IF v_period_closed OR v_period_locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot post a currency revaluation in a locked or closed fiscal period'
      USING ERRCODE = '23514';
  END IF;

  -- Read under a share lock on the company's settings row, held until this
  -- transaction ends: no trigger reads the date again when the drafts are
  -- posted, so without it a lock date saved after this read and before the
  -- commit would let the pair be posted behind it. A save waits for this
  -- transaction instead; a save in flight is waited for, and its date read.
  SELECT cs.bookkeeping_locked_through
    INTO v_company_lock_date
    FROM public.company_settings cs
   WHERE cs.company_id = p_company_id
     FOR SHARE;

  IF v_company_lock_date IS NOT NULL AND v_month_end <= v_company_lock_date THEN
    RAISE EXCEPTION 'Bookkeeping is locked through %', v_company_lock_date
      USING ERRCODE = '23514';
  END IF;

  -- The återföring: a currency_revaluation draft naming the revaluation,
  -- dated the next day, in the same financial year.
  PERFORM 1
    FROM public.journal_entries je
   WHERE je.id = p_reversal_entry_id
     AND je.company_id = p_company_id
     AND je.status = 'draft'
     AND je.source_type = 'currency_revaluation'
     AND je.source_id = p_revaluation_entry_id
     AND je.fiscal_period_id = v_fiscal_period_id
     AND je.entry_date = v_month_end + 1
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Valid återföring draft not found: %', p_reversal_entry_id
      USING ERRCODE = '22023';
  END IF;

  -- The lines are locked too, so what is checked below is what is posted:
  -- an edit or a delete of a line waits for this transaction and then meets
  -- a posted verifikat.
  PERFORM 1
    FROM public.journal_entry_lines l
   WHERE l.journal_entry_id IN (p_revaluation_entry_id, p_reversal_entry_id)
     FOR UPDATE;

  -- The återföring turns the revaluation back account for account, and the
  -- revaluation books something.
  IF NOT EXISTS (
       SELECT 1 FROM public.journal_entry_lines l WHERE l.journal_entry_id = p_revaluation_entry_id
     )
     OR EXISTS (
       SELECT 1
         FROM (
           SELECT l.account_number, sum(l.debit_amount - l.credit_amount) AS net
             FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = p_revaluation_entry_id
            GROUP BY l.account_number
         ) revaluation
         FULL JOIN (
           SELECT l.account_number, sum(l.debit_amount - l.credit_amount) AS net
             FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = p_reversal_entry_id
            GROUP BY l.account_number
         ) reversal ON reversal.account_number = revaluation.account_number
        WHERE coalesce(revaluation.net, 0) + coalesce(reversal.net, 0) <> 0
     ) THEN
    RAISE EXCEPTION 'The återföring does not turn the currency revaluation back account for account'
      USING ERRCODE = '23514';
  END IF;

  -- The claim, read under the company lock: one revaluation per month end
  -- while it stands. It stands when it is posted, or stornoed while an
  -- återföring of it is still posted, or stornoed with no återföring of its
  -- own (the shape from before the återföring was its own verifikat, when the
  -- storno itself turned the month back). Only a pair stornoed whole leaves
  -- the month end free (monthEndRevaluationStands in
  -- src/lib/bookkeeping/currency-revaluation.ts). A request that waited for
  -- another one's pair reads it here.
  IF EXISTS (
    SELECT 1
      FROM public.journal_entries je
     WHERE je.company_id = p_company_id
       AND je.fiscal_period_id = v_fiscal_period_id
       AND je.source_type = 'currency_revaluation'
       AND je.source_id IS NULL
       AND je.entry_date = v_month_end
       AND (
         je.status = 'posted'
         OR (
           je.status = 'reversed'
           AND (
             NOT EXISTS (
               SELECT 1
                 FROM public.journal_entries r
                WHERE r.company_id = p_company_id
                  AND r.fiscal_period_id = v_fiscal_period_id
                  AND r.source_type = 'currency_revaluation'
                  AND r.source_id = je.id
                  AND r.status IN ('posted', 'reversed')
             )
             OR EXISTS (
               SELECT 1
                 FROM public.journal_entries r
                WHERE r.company_id = p_company_id
                  AND r.fiscal_period_id = v_fiscal_period_id
                  AND r.source_type = 'currency_revaluation'
                  AND r.source_id = je.id
                  AND r.status = 'posted'
             )
           )
         )
       )
  ) THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_EXISTS' USING ERRCODE = 'PT409';
  END IF;

  SELECT committed.voucher_number
    INTO v_revaluation_number
    FROM public.commit_journal_entry(
      p_company_id,
      p_revaluation_entry_id,
      p_commit_method,
      NULL,
      p_actor_type,
      p_actor_label
    ) AS committed;

  SELECT committed.voucher_number
    INTO v_reversal_number
    FROM public.commit_journal_entry(
      p_company_id,
      p_reversal_entry_id,
      p_commit_method,
      NULL,
      p_actor_type,
      p_actor_label
    ) AS committed;

  RETURN QUERY SELECT v_revaluation_number, v_reversal_number;
END;
$function$;

REVOKE ALL ON FUNCTION public.commit_monthly_currency_revaluation(
  uuid, uuid, uuid, text, text, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.commit_monthly_currency_revaluation(
  uuid, uuid, uuid, text, text, text
) TO authenticated, service_role;

COMMENT ON FUNCTION public.commit_monthly_currency_revaluation(
  uuid, uuid, uuid, text, text, text
) IS 'Posts a month end''s currency revaluation and its återföring of the next day in one transaction, under the company lock: refuses a revaluation for a month end whose pair still stands, unless the pair was stornoed whole (PT409 FX_MONTHLY_REVALUATION_EXISTS), and an återföring that does not turn the revaluation back account for account. Voucher numbering is delegated to commit_journal_entry.';

NOTIFY pgrst, 'reload schema';
