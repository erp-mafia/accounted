-- A month end's currency revaluation pair is kept whole across its dates,
-- its locks and the requests around it.
--
-- The monthly currency revaluation (src/lib/bookkeeping/currency-revaluation-monthly.ts)
-- posts a month end's revaluation and its återföring of the next day
-- together (commit_monthly_currency_revaluation, 20261210021500). The two
-- turn each other back across the month end, so the balansdag is valued by
-- the year-end close alone: monetary items at the balansdag rate (ÅRL 4 kap.
-- 13 §; BFNAR 2012:1 punkt 30.3; BFNAR 2016:10 punkterna 13.5 and 17.8). The
-- pair is undone only whole, by a storno of each half, a rättelsepost (BFL 5
-- kap. 5 §; BFNAR 2013:2 punkt 2.17-2.18): on its own date, or on the
-- balansdag by the year's revaluation for a half a storno by hand left
-- alone. Each piece below closes a way the pair could still come apart.
--
-- 1. month_end_revaluation_halves_left_standing: the halves of a fiscal
--    year's pairs left standing alone, the SQL twin of
--    monthEndHalvesLeftStanding in src/lib/bookkeeping/currency-revaluation.ts.
--    A pair is a revaluation (no source_id) and the återföringar of the same
--    company and fiscal year that name it. A verifikat stands while it is
--    posted and no posted storno reverses it: a storno counts from its
--    commit, also before its original is marked reversed. Internal: only
--    the functions below read it.
--
-- 2. commit_month_end_revaluation_half_storno: the storno of a half, posted
--    and its half marked reversed in one transaction under the company lock
--    (reverseEntry in src/lib/bookkeeping/engine.ts drafts it). The storno
--    was committed, then the half marked reversed in a second request, and
--    the half's date rules were read before either: a lock date saved in
--    between let the återföring be stornoed while its revaluation stood on a
--    month end that takes no write, and a failure between the two left a
--    storno posted and then cancelled while the half stood. Here the lock
--    date and the year are read under share locks held until the storno is
--    posted (the order commit_monthly_currency_revaluation takes them in),
--    and refused by name: a storno dated another day than the half's own,
--    of an återföring whose revaluation stands on a month end behind the
--    lock date, or of a half while the year's own revaluation stands on or
--    after it, which would leave the other half beside that valuation
--    (FX_MONTHLY_REVALUATION_STORNO_REFUSED, the reason in DETAIL and the
--    date in HINT, for the valuation its date and id), and of a half
--    stornoed already (FX_MONTHLY_REVALUATION_HALF_STORNOED). p_balansdag
--    is the year's revaluation's repair: a half left standing alone,
--    stornoed on the fiscal year's last day
--    (FX_MONTHLY_REVALUATION_PAIR_CHANGED when it no longer stands alone).
--
-- 3. refuse_revaluation_beside_month_end_half: a currency revaluation that
--    is not a month end's (the year's own, as the year-end close posts it,
--    or one on a mid-year date) is not posted while a half dated on or
--    before it stands alone (PT409 FX_MONTHLY_REVALUATION_HALF_STANDS, the
--    half's id in DETAIL). The year's revaluation read the year, stornoed
--    the halves left alone and then posted; a storno by hand between the
--    read and the posting left a half beside the valuation. The trigger
--    fires inside commit_journal_entry, under the company lock every storno
--    of a half is posted under, so it reads every storno committed before
--    it; executeCurrencyRevaluation reads the year again and stornoes the
--    half first.
--
-- 4. commit_monthly_currency_revaluation, redefined from 20261210021500:
--    - p_repair_storno_ids: the storno drafts of the halves of this month
--      end's pair left standing alone, posted in the same transaction as the
--      new pair (each through commit_month_end_revaluation_half_storno, on
--      its own date). They were posted first, in requests of their own, so a
--      pair refused after them (an account made inactive) left the month
--      undone. The drafts must be those halves exactly, each once
--      (FX_MONTHLY_REVALUATION_PAIR_CHANGED otherwise: the pair changed
--      since the caller read it).
--    - The fiscal year is read under a share lock, after the lock date's:
--      lockPeriod writes locked_at with a plain update, so a period lock
--      saved after the read was not seen and the pair was posted into a
--      locked year. A save now waits for the pair, and a save in flight is
--      waited for and read. The refusals and their order are as before.
--    - The claim reads the pair's dated effects: a month end is free again
--      only when its revaluation and every återföring of it are stornoed,
--      each on its own date. A storno dated later (the year's revaluation
--      stornoes a half left alone on the balansdag) leaves the half's effect
--      in the ledger until then, so a new pair would count the month twice
--      in that time.
--    The other refusals, the numbering through commit_journal_entry and the
--    return shape are as they were. The parameter is new, so the function is
--    dropped and created again (CREATE OR REPLACE would leave two candidates
--    for PostgREST); its grants and comment are restated.
--
-- Copied: commit_monthly_currency_revaluation from 20261210021500, its newest
-- definition. The enforcement triggers and the voucher numbering are
-- untouched.
--
-- pg-test: tests/pg/commit-monthly-currency-revaluation.pg.test.ts

-- 1. The halves left standing alone.

CREATE FUNCTION public.month_end_revaluation_halves_left_standing(p_company_id uuid, p_fiscal_period_id uuid)
RETURNS TABLE(entry_id uuid, entry_date date, month_end date)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
  WITH year_rows AS (
    SELECT je.id,
           je.source_id,
           je.entry_date,
           je.status = 'posted' AND NOT EXISTS (
             SELECT 1
               FROM public.journal_entries s
              WHERE s.company_id = p_company_id
                AND s.reverses_id = je.id
                AND s.source_type = 'storno'
                AND s.status = 'posted'
           ) AS stands
      FROM public.journal_entries je
     WHERE je.company_id = p_company_id
       AND je.fiscal_period_id = p_fiscal_period_id
       AND je.source_type = 'currency_revaluation'
       AND je.status IN ('posted', 'reversed')
  ),
  pairs AS (
    SELECT rv.id AS revaluation_id,
           rv.entry_date AS month_end,
           rv.stands AS revaluation_stands,
           tb.id AS reversal_id,
           tb.entry_date AS reversal_date,
           tb.stands AS reversal_stands
      FROM year_rows rv
      JOIN year_rows tb ON tb.source_id = rv.id
     WHERE rv.source_id IS NULL
  )
  -- An återföring that stands while its revaluation does not.
  SELECT p.reversal_id, p.reversal_date, p.month_end
    FROM pairs p
   WHERE NOT p.revaluation_stands
     AND p.reversal_stands
  UNION ALL
  -- A revaluation that stands while none of its återföringar does.
  SELECT p.revaluation_id, p.month_end, p.month_end
    FROM pairs p
   WHERE p.revaluation_stands
   GROUP BY p.revaluation_id, p.month_end
  HAVING NOT bool_or(p.reversal_stands)
$function$;

COMMENT ON FUNCTION public.month_end_revaluation_halves_left_standing(uuid, uuid) IS
  'The halves of a fiscal year''s month end currency revaluation pairs left standing alone (20261212160200): an återföring that stands while the revaluation it names does not, and a revaluation that stands while none of its återföringar does. A verifikat stands while it is posted and no posted storno reverses it. The SQL twin of monthEndHalvesLeftStanding in src/lib/bookkeeping/currency-revaluation.ts.';

REVOKE ALL ON FUNCTION public.month_end_revaluation_halves_left_standing(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.month_end_revaluation_halves_left_standing(uuid, uuid) TO service_role;

-- 2. The storno of a half.

CREATE FUNCTION public.commit_month_end_revaluation_half_storno(
  p_company_id uuid,
  p_storno_entry_id uuid,
  p_balansdag boolean DEFAULT false,
  p_commit_method text DEFAULT NULL,
  p_actor_type text DEFAULT NULL,
  p_actor_label text DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_half_id uuid;
  v_storno_date date;
  v_storno_period_id uuid;
  v_half_status text;
  v_half_date date;
  v_half_source_id uuid;
  v_half_period_id uuid;
  v_company_lock_date date;
  v_period_end date;
  v_period_closed boolean;
  v_period_locked_at timestamptz;
  v_month_end date;
  v_year_revaluation_id uuid;
  v_year_revaluation_date date;
  v_voucher_number integer;
  v_marked integer;
BEGIN
  -- First, as in commit_journal_entry: the company lock, which refuses a
  -- caller that may not write the company (42501). Every storno of a half
  -- and every verifikat is posted under it.
  PERFORM public.lock_cash_account_company(p_company_id);

  -- The storno draft, locked from here: commit_journal_entry takes the same
  -- lock and checks the status again.
  SELECT je.reverses_id, je.entry_date, je.fiscal_period_id
    INTO v_half_id, v_storno_date, v_storno_period_id
    FROM public.journal_entries je
   WHERE je.id = p_storno_entry_id
     AND je.company_id = p_company_id
     AND je.status = 'draft'
     AND je.source_type = 'storno'
     AND je.reverses_id IS NOT NULL
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Valid storno draft not found: %', p_storno_entry_id
      USING ERRCODE = '22023';
  END IF;

  -- The half it reverses, locked too: no other storno marks it meanwhile.
  SELECT h.status, h.entry_date, h.source_id, h.fiscal_period_id
    INTO v_half_status, v_half_date, v_half_source_id, v_half_period_id
    FROM public.journal_entries h
   WHERE h.id = v_half_id
     AND h.company_id = p_company_id
     FOR UPDATE;

  IF NOT FOUND OR NOT public.is_month_end_revaluation_half(v_half_id) THEN
    RAISE EXCEPTION 'Not half of a month end currency revaluation pair: %', v_half_id
      USING ERRCODE = '22023';
  END IF;

  IF v_storno_period_id IS DISTINCT FROM v_half_period_id THEN
    RAISE EXCEPTION 'The storno is not in the fiscal year of the verifikat it reverses'
      USING ERRCODE = '22023';
  END IF;

  IF v_half_status <> 'posted' OR EXISTS (
       SELECT 1
         FROM public.journal_entries s
        WHERE s.company_id = p_company_id
          AND s.reverses_id = v_half_id
          AND s.source_type = 'storno'
          AND s.status = 'posted'
     ) THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_HALF_STORNOED'
      USING ERRCODE = 'PT409', DETAIL = v_half_id::text;
  END IF;

  -- The lock date, then the fiscal year, under share locks held until the
  -- storno is posted: the triggers read them without a lock, so a save in
  -- flight is not seen there, and no trigger reads the lock date against
  -- the month end of an återföring's revaluation. A save waits for this
  -- transaction; a save in flight is waited for, and read. The order
  -- commit_monthly_currency_revaluation takes them in.
  SELECT cs.bookkeeping_locked_through
    INTO v_company_lock_date
    FROM public.company_settings cs
   WHERE cs.company_id = p_company_id
     FOR SHARE;

  SELECT fp.period_end, fp.is_closed, fp.locked_at
    INTO v_period_end, v_period_closed, v_period_locked_at
    FROM public.fiscal_periods fp
   WHERE fp.id = v_half_period_id
     AND fp.company_id = p_company_id
     FOR SHARE;

  IF p_balansdag THEN
    -- The year's revaluation on its balansdag: a half left standing alone,
    -- stornoed on the fiscal year's last day before the balansdag is valued.
    IF v_storno_date <> v_period_end THEN
      RAISE EXCEPTION 'A storno on the balansdag is dated the last day of the fiscal year: %', v_period_end
        USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
         SELECT 1
           FROM public.month_end_revaluation_halves_left_standing(p_company_id, v_half_period_id) h
          WHERE h.entry_id = v_half_id
       ) THEN
      RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_PAIR_CHANGED'
        USING ERRCODE = 'PT409', DETAIL = v_half_id::text;
    END IF;
  ELSE
    -- Any other storno keeps the half's own date.
    IF v_storno_date <> v_half_date THEN
      RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_STORNO_REFUSED'
        USING ERRCODE = 'PT409', DETAIL = 'own_date_only', HINT = v_storno_date::text;
    END IF;
    -- The återföring of a revaluation that stands: its storno leaves the
    -- revaluation alone, which only a storno on the month end itself takes
    -- back. Behind the lock date the pair stands whole instead.
    IF v_half_source_id IS NOT NULL THEN
      SELECT r.entry_date
        INTO v_month_end
        FROM public.journal_entries r
       WHERE r.id = v_half_source_id
         AND r.company_id = p_company_id
         AND r.status = 'posted'
         AND NOT EXISTS (
           SELECT 1
             FROM public.journal_entries s
            WHERE s.company_id = p_company_id
              AND s.reverses_id = r.id
              AND s.source_type = 'storno'
              AND s.status = 'posted'
         );
      IF FOUND AND v_company_lock_date IS NOT NULL AND v_month_end <= v_company_lock_date THEN
        RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_STORNO_REFUSED'
          USING ERRCODE = 'PT409', DETAIL = 'month_end_locked', HINT = v_month_end::text;
      END IF;
    END IF;
    -- The year's own revaluation (no source_id, no återföring of the year
    -- names it) stands on or after the half: a storno of the half would leave
    -- the other half beside that valuation, and the one run that stornoes a
    -- half left alone, the year's revaluation on the balansdag, has posted
    -- already. Refused, naming the valuation (its date and id in HINT): its
    -- storno, as a reopened year makes, comes first, then the half's, and the
    -- year is valued again (ÅRL 4 kap. 13 §).
    SELECT y.id, y.entry_date
      INTO v_year_revaluation_id, v_year_revaluation_date
      FROM public.journal_entries y
     WHERE y.company_id = p_company_id
       AND y.fiscal_period_id = v_half_period_id
       AND y.source_type = 'currency_revaluation'
       AND y.source_id IS NULL
       AND y.status = 'posted'
       AND y.entry_date >= v_half_date
       AND NOT EXISTS (
         SELECT 1
           FROM public.journal_entries tb
          WHERE tb.company_id = p_company_id
            AND tb.fiscal_period_id = y.fiscal_period_id
            AND tb.source_type = 'currency_revaluation'
            AND tb.source_id = y.id
            AND tb.status IN ('posted', 'reversed')
       )
       AND NOT EXISTS (
         SELECT 1
           FROM public.journal_entries s
          WHERE s.company_id = p_company_id
            AND s.reverses_id = y.id
            AND s.source_type = 'storno'
            AND s.status = 'posted'
       )
     ORDER BY y.entry_date, y.id
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_STORNO_REFUSED'
        USING ERRCODE = 'PT409', DETAIL = 'year_revaluation_stands',
              HINT = v_year_revaluation_date::text || ' ' || v_year_revaluation_id::text;
    END IF;
  END IF;

  IF v_period_closed OR v_period_locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot reverse a currency revaluation in a locked or closed fiscal period'
      USING ERRCODE = '23514';
  END IF;

  IF v_company_lock_date IS NOT NULL AND v_storno_date <= v_company_lock_date THEN
    RAISE EXCEPTION 'Bookkeeping is locked through %', v_company_lock_date
      USING ERRCODE = '23514';
  END IF;

  -- The storno turns the half back account for account, and books something.
  PERFORM 1
    FROM public.journal_entry_lines l
   WHERE l.journal_entry_id = p_storno_entry_id
     FOR UPDATE;

  IF NOT EXISTS (
       SELECT 1 FROM public.journal_entry_lines l WHERE l.journal_entry_id = p_storno_entry_id
     )
     OR EXISTS (
       SELECT 1
         FROM (
           SELECT l.account_number, sum(l.debit_amount - l.credit_amount) AS net
             FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = v_half_id
            GROUP BY l.account_number
         ) half
         FULL JOIN (
           SELECT l.account_number, sum(l.debit_amount - l.credit_amount) AS net
             FROM public.journal_entry_lines l
            WHERE l.journal_entry_id = p_storno_entry_id
            GROUP BY l.account_number
         ) storno ON storno.account_number = half.account_number
        WHERE coalesce(half.net, 0) + coalesce(storno.net, 0) <> 0
     ) THEN
    RAISE EXCEPTION 'The storno does not turn the verifikat back account for account'
      USING ERRCODE = '23514';
  END IF;

  SELECT committed.voucher_number
    INTO v_voucher_number
    FROM public.commit_journal_entry(
      p_company_id,
      p_storno_entry_id,
      p_commit_method,
      NULL,
      p_actor_type,
      p_actor_label
    ) AS committed;

  UPDATE public.journal_entries
     SET status = 'reversed',
         reversed_by_id = p_storno_entry_id
   WHERE id = v_half_id
     AND company_id = p_company_id
     AND status = 'posted';

  GET DIAGNOSTICS v_marked = ROW_COUNT;
  IF v_marked <> 1 THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_HALF_STORNOED'
      USING ERRCODE = 'PT409', DETAIL = v_half_id::text;
  END IF;

  RETURN v_voucher_number;
END;
$function$;

REVOKE ALL ON FUNCTION public.commit_month_end_revaluation_half_storno(
  uuid, uuid, boolean, text, text, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.commit_month_end_revaluation_half_storno(
  uuid, uuid, boolean, text, text, text
) TO authenticated, service_role;

COMMENT ON FUNCTION public.commit_month_end_revaluation_half_storno(
  uuid, uuid, boolean, text, text, text
) IS 'Posts the storno of half of a month end''s currency revaluation pair and marks the half reversed in one transaction, under the company lock, with the lock date and the fiscal year read under share locks (20261212160200): on the half''s own date, refusing an återföring''s storno while its revaluation stands on a month end behind the lock date, and a half''s storno while the year''s own revaluation stands on or after it (PT409 FX_MONTHLY_REVALUATION_STORNO_REFUSED), or with p_balansdag on the fiscal year''s last day for a half left standing alone. Returns the storno''s voucher number, drawn by commit_journal_entry.';

-- 3. No valuation beside a half left alone.

CREATE FUNCTION public.refuse_revaluation_beside_month_end_half()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_period_end date;
  v_half_id uuid;
BEGIN
  SELECT fp.period_end
    INTO v_period_end
    FROM public.fiscal_periods fp
   WHERE fp.id = NEW.fiscal_period_id;

  -- A month end's revaluation, posted with its återföring of the next day
  -- (commit_monthly_currency_revaluation, whose återföring is still a draft
  -- here): the month's, not a valuation of the year.
  IF NEW.entry_date < v_period_end
     AND extract(day FROM NEW.entry_date + 1) = 1
     AND EXISTS (
       SELECT 1
         FROM public.journal_entries tb
        WHERE tb.company_id = NEW.company_id
          AND tb.fiscal_period_id = NEW.fiscal_period_id
          AND tb.source_type = 'currency_revaluation'
          AND tb.source_id = NEW.id
          AND tb.entry_date = NEW.entry_date + 1
          AND tb.status IN ('draft', 'posted', 'reversed')
     ) THEN
    RETURN NEW;
  END IF;

  -- A month end's revaluation on this same day whose pair stands whole: the
  -- day is valued already (postedBalansdagRevaluationIn in
  -- src/lib/bookkeeping/currency-revaluation.ts). Refused by the same name,
  -- so the run reads the year again and answers that the valuation exists;
  -- the other order is held by the pair door's claim.
  SELECT rv.id
    INTO v_half_id
    FROM public.journal_entries rv
    JOIN public.journal_entries tb
      ON tb.company_id = rv.company_id
     AND tb.fiscal_period_id = rv.fiscal_period_id
     AND tb.source_type = 'currency_revaluation'
     AND tb.source_id = rv.id
     AND tb.entry_date = rv.entry_date + 1
     AND tb.status = 'posted'
   WHERE rv.company_id = NEW.company_id
     AND rv.fiscal_period_id = NEW.fiscal_period_id
     AND rv.id <> NEW.id
     AND rv.source_type = 'currency_revaluation'
     AND rv.source_id IS NULL
     AND rv.status = 'posted'
     AND rv.entry_date = NEW.entry_date
     AND NOT EXISTS (
       SELECT 1
         FROM public.journal_entries s
        WHERE s.reverses_id IN (rv.id, tb.id)
          AND s.status = 'posted'
     )
   ORDER BY rv.id
   LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_HALF_STANDS'
      USING ERRCODE = 'PT409', DETAIL = v_half_id::text;
  END IF;

  SELECT h.entry_id
    INTO v_half_id
    FROM public.month_end_revaluation_halves_left_standing(NEW.company_id, NEW.fiscal_period_id) h
   WHERE h.entry_date <= NEW.entry_date
   ORDER BY h.entry_date, h.entry_id
   LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_HALF_STANDS'
      USING ERRCODE = 'PT409', DETAIL = v_half_id::text;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.refuse_revaluation_beside_month_end_half() FROM PUBLIC, anon, authenticated;

-- lock_timeout: CREATE TRIGGER takes a short table lock on journal_entries.
-- If a long transaction holds it, the migration fails after 5 s and is
-- re-run, instead of queueing every commit behind it (precedent
-- 20261016110000). One statement, so the limit holds whether the runner
-- sends the file in a transaction or not.

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE TRIGGER refuse_revaluation_beside_month_end_half
    BEFORE UPDATE OF status ON public.journal_entries
    FOR EACH ROW
    WHEN (
      OLD.status = 'draft'
      AND NEW.status = 'posted'
      AND NEW.source_type = 'currency_revaluation'
      AND NEW.source_id IS NULL
    )
    EXECUTE FUNCTION public.refuse_revaluation_beside_month_end_half();
END;
$$;

COMMENT ON FUNCTION public.refuse_revaluation_beside_month_end_half() IS
  'Trigger function (20261212160200): a currency revaluation that is not a month end''s is not posted while half of a month end''s pair dated on or before it stands alone, nor on a month end whose pair stands whole (PT409 FX_MONTHLY_REVALUATION_HALF_STANDS, the half''s or the month end revaluation''s id in DETAIL). Fires inside commit_journal_entry, under the company lock.';

-- 4. The month end's pair, with the repair of its halves left alone.

DROP FUNCTION public.commit_monthly_currency_revaluation(uuid, uuid, uuid, text, text, text);

CREATE FUNCTION public.commit_monthly_currency_revaluation(
  p_company_id uuid,
  p_revaluation_entry_id uuid,
  p_reversal_entry_id uuid,
  p_commit_method text DEFAULT NULL,
  p_actor_type text DEFAULT NULL,
  p_actor_label text DEFAULT NULL,
  p_repair_storno_ids uuid[] DEFAULT '{}'::uuid[]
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
  v_repair_ids uuid[] := coalesce(p_repair_storno_ids, '{}'::uuid[]);
  v_halves uuid[];
  v_repaired uuid[];
  v_repair_count integer;
  v_repair_id uuid;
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

  -- Read under a share lock on the company's settings row, held until this
  -- transaction ends, so the pair is judged against one lock date: the
  -- trigger that reads it as each verifikat is posted
  -- (trg_enforce_company_lock_date_on_post) reads it without a lock. A save
  -- waits for this transaction instead; a save in flight is waited for, and
  -- its date read. Taken before the fiscal year's row, as a save of a later
  -- lock date takes them (guard_sie_company_lock_date).
  SELECT cs.bookkeeping_locked_through
    INTO v_company_lock_date
    FROM public.company_settings cs
   WHERE cs.company_id = p_company_id
     FOR SHARE;

  -- The fiscal year, under a share lock held until the pair is posted as
  -- well: lockPeriod writes locked_at with a plain update, and
  -- enforce_period_lock reads it without a lock, so a lock in flight was not
  -- seen. A lock saved after this read waits for the pair, and a lock in
  -- flight is waited for and read.
  SELECT fp.period_start, fp.period_end, fp.is_closed, fp.locked_at
    INTO v_period_start, v_period_end, v_period_closed, v_period_locked_at
    FROM public.fiscal_periods fp
   WHERE fp.id = v_fiscal_period_id
     AND fp.company_id = p_company_id
     FOR SHARE;

  -- A month end inside the financial year, before its balansdag: the
  -- balansdag is valued by the year-end close and stands (ÅRL 4 kap. 13 §).
  IF NOT FOUND
     OR extract(day FROM v_month_end + 1) <> 1
     OR v_month_end < v_period_start
     OR v_month_end >= v_period_end THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_DATE_INVALID'
      USING ERRCODE = '22023';
  END IF;

  -- The locks, checked here as well as by the triggers, which read them one
  -- verifikat at a time: here the pair is refused before anything of it is
  -- posted. The återföring is dated after the revaluation, so a lock date
  -- that spares the revaluation spares it too, and the storno of a half of
  -- this month end's pair, dated the month end or the day after.
  IF v_period_closed OR v_period_locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot post a currency revaluation in a locked or closed fiscal period'
      USING ERRCODE = '23514';
  END IF;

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

  -- The repair: the halves of this month end's pair left standing alone,
  -- read under the company lock, are stornoed here, each on its own date, in
  -- the transaction that posts the new pair, so a pair refused below leaves
  -- them as they were. The caller's storno drafts are those halves exactly,
  -- each once; anything else means the pair changed since the caller read it.
  SELECT coalesce(array_agg(h.entry_id ORDER BY h.entry_id), '{}'::uuid[])
    INTO v_halves
    FROM public.month_end_revaluation_halves_left_standing(p_company_id, v_fiscal_period_id) h
   WHERE h.month_end = v_month_end;

  SELECT coalesce(array_agg(s.reverses_id ORDER BY s.reverses_id), '{}'::uuid[]), count(*)
    INTO v_repaired, v_repair_count
    FROM public.journal_entries s
   WHERE s.id = ANY (v_repair_ids)
     AND s.company_id = p_company_id
     AND s.status = 'draft'
     AND s.source_type = 'storno';

  IF v_repair_count <> cardinality(v_repair_ids) OR v_repaired <> v_halves THEN
    RAISE EXCEPTION 'FX_MONTHLY_REVALUATION_PAIR_CHANGED'
      USING ERRCODE = 'PT409';
  END IF;

  FOR v_repair_id IN
    SELECT s.id
      FROM public.journal_entries s
     WHERE s.id = ANY (v_repair_ids)
     ORDER BY s.entry_date, s.id
  LOOP
    PERFORM public.commit_month_end_revaluation_half_storno(
      p_company_id,
      v_repair_id,
      false,
      p_commit_method,
      p_actor_type,
      p_actor_label
    );
  END LOOP;

  -- The claim, read under the company lock: one revaluation per month end
  -- while it stands. It is free again only when the revaluation and every
  -- återföring of it are stornoed, each on its own date, so nothing of the
  -- pair is left in the ledger on any day; a storno dated later (the year's
  -- revaluation stornoes a half left alone on the balansdag) leaves the
  -- half's effect until then. A revaluation stornoed with no återföring of
  -- its own (the shape from before the återföring was its own verifikat,
  -- when the storno itself turned the month back) stands too. The rule of
  -- monthEndRevaluationStands in src/lib/bookkeeping/currency-revaluation.ts.
  -- A request that waited for another one's pair reads it here.
  IF EXISTS (
    WITH year_rows AS (
      SELECT je.id,
             je.source_id,
             je.entry_date,
             (
               SELECT min(s.entry_date)
                 FROM public.journal_entries s
                WHERE s.company_id = p_company_id
                  AND s.reverses_id = je.id
                  AND s.source_type = 'storno'
                  AND s.status = 'posted'
             ) AS stornoed_on
        FROM public.journal_entries je
       WHERE je.company_id = p_company_id
         AND je.fiscal_period_id = v_fiscal_period_id
         AND je.source_type = 'currency_revaluation'
         AND je.status IN ('posted', 'reversed')
    )
    SELECT 1
      FROM year_rows rv
     WHERE rv.source_id IS NULL
       AND rv.entry_date = v_month_end
       AND NOT (
         rv.stornoed_on IS NOT DISTINCT FROM rv.entry_date
         AND EXISTS (SELECT 1 FROM year_rows tb WHERE tb.source_id = rv.id)
         AND NOT EXISTS (
           SELECT 1
             FROM year_rows tb
            WHERE tb.source_id = rv.id
              AND tb.stornoed_on IS DISTINCT FROM tb.entry_date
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
  uuid, uuid, uuid, text, text, text, uuid[]
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.commit_monthly_currency_revaluation(
  uuid, uuid, uuid, text, text, text, uuid[]
) TO authenticated, service_role;

COMMENT ON FUNCTION public.commit_monthly_currency_revaluation(
  uuid, uuid, uuid, text, text, text, uuid[]
) IS 'Posts a month end''s currency revaluation and its återföring of the next day in one transaction, under the company lock, with the lock date and the fiscal year read under share locks (20261212160200): first the storno drafts of the halves of the month end''s pair left standing alone, each on its own date (p_repair_storno_ids, exactly those halves, else PT409 FX_MONTHLY_REVALUATION_PAIR_CHANGED), then refuses a revaluation for a month end whose pair still has an effect on some day, unless the pair was stornoed whole on its own dates (PT409 FX_MONTHLY_REVALUATION_EXISTS), and an återföring that does not turn the revaluation back account for account. Voucher numbering is delegated to commit_journal_entry.';

NOTIFY pgrst, 'reload schema';
