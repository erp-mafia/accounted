-- =============================================================================
-- A year of finansiella leasingavtal, booked in one transaction
--
-- The register booked a year in separate statements: each new lease's start
-- verifikat, its link (finance_leases.initial_entry_id), the year-end
-- verifikat, and last the year's row in finance_lease_postings. The year was
-- recorded only after both verifikat were posted, so a retry after a failure
-- between them, or a second request at the same time (a double click), posted
-- the year-end again, and the start too when its link was not written.
--
--   1. commit_finance_lease_year: the year's drafts, made through the posting
--      port, are numbered here after the year is recorded, in one transaction.
--      A second booking of the year is refused before any number is drawn,
--      and a refused booking numbers nothing. A booking with nothing to post
--      records no year, so a lease added later can still be booked with it.
--      K3 years only: K3 has the lessee capitalise a finansiellt leasingavtal
--      (BFNAR 2012:1 punkt 20.5); K2 reports every lease as operational
--      (BFNAR 2016:10 punkt 7.10 and 9.4, kommentarerna).
--   2. finance_leases.initial_entry_id is written by that function alone. A
--      session could clear it on a booked lease and then delete the lease
--      (the delete policy reads the link), or set it on a lease whose start
--      was never booked.
--   3. finance_lease_postings is written by that function alone. A session
--      could insert a year's row by hand, and the year was then refused as
--      booked forever with nothing posted.
--
-- No posted entry is touched; numbering stays commit_journal_entry's.
--
-- pg-test: tests/pg/finance-lease-year-commit.pg.test.ts
-- =============================================================================

-- =============================================================================
-- 1. commit_finance_lease_year
-- =============================================================================
-- p_starts: [{ "lease_id": uuid, "entry_id": uuid }], each new lease's start
-- draft (source_type 'system', dated the lease's start), numbered in the order
-- given. p_year_end_entry_id: the year_end draft on balansdagen, or NULL when
-- the year has no adjustment. Returns each numbered verifikat; with neither a
-- start nor a year-end, nothing, and no year is recorded.
CREATE FUNCTION public.commit_finance_lease_year(
  p_company_id uuid,
  p_fiscal_period_id uuid,
  p_starts jsonb,
  p_year_end_entry_id uuid,
  p_actor_type text DEFAULT NULL,
  p_actor_label text DEFAULT NULL
)
RETURNS TABLE(entry_id uuid, voucher_number integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_period_start date;
  v_period_end date;
  v_period_closed boolean;
  v_period_locked_at timestamptz;
  v_company_lock_date date;
  v_chosen boolean;
  v_start record;
  v_lease public.finance_leases%ROWTYPE;
  v_voucher_number integer;
BEGIN
  -- Who may post: commit_journal_entry's own rule, asked before any work.
  IF (public.jwt_caller_is_end_user()
      OR current_setting('role', true) IN ('authenticated', 'anon')
      OR auth.uid() IS NOT NULL)
     AND NOT public.caller_can_write_company(p_company_id) THEN
    RAISE EXCEPTION 'unauthorized finance lease posting for company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  IF p_starts IS NULL
     OR jsonb_typeof(p_starts) <> 'array'
     OR EXISTS (
       SELECT 1
         FROM jsonb_array_elements(p_starts) AS e(v)
        WHERE jsonb_typeof(e.v) <> 'object'
           OR jsonb_typeof(e.v -> 'lease_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(e.v -> 'entry_id') IS DISTINCT FROM 'string'
     ) THEN
    RAISE EXCEPTION 'Invalid finance lease starts' USING ERRCODE = '22023';
  END IF;

  -- Each lease and each draft once.
  IF (SELECT count(DISTINCT (e.v ->> 'lease_id')::uuid) FROM jsonb_array_elements(p_starts) AS e(v))
       <> jsonb_array_length(p_starts)
     OR (SELECT count(DISTINCT (e.v ->> 'entry_id')::uuid) FROM jsonb_array_elements(p_starts) AS e(v))
       <> jsonb_array_length(p_starts)
     OR p_year_end_entry_id IN (SELECT (e.v ->> 'entry_id')::uuid FROM jsonb_array_elements(p_starts) AS e(v)) THEN
    RAISE EXCEPTION 'A finance lease or draft is named twice' USING ERRCODE = '22023';
  END IF;

  -- Serialises the company's postings like every other posting: a second
  -- booking of the year waits here for the first.
  PERFORM public.lock_cash_account_company(p_company_id);

  SELECT fp.period_start, fp.period_end, fp.is_closed, fp.locked_at
    INTO v_period_start, v_period_end, v_period_closed, v_period_locked_at
    FROM public.fiscal_periods fp
   WHERE fp.id = p_fiscal_period_id
     AND fp.company_id = p_company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Fiscal period not found: %', p_fiscal_period_id USING ERRCODE = 'P0002';
  END IF;

  IF v_period_closed OR v_period_locked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot book finance leases in a locked or closed fiscal period'
      USING ERRCODE = '23514';
  END IF;

  SELECT cs.bookkeeping_locked_through, cs.finance_lease_capitalisation
    INTO v_company_lock_date, v_chosen
    FROM public.company_settings cs
   WHERE cs.company_id = p_company_id;

  IF v_company_lock_date IS NOT NULL AND v_period_end <= v_company_lock_date THEN
    RAISE EXCEPTION 'Bookkeeping is locked through %', v_company_lock_date
      USING ERRCODE = '23514';
  END IF;

  -- K3 years only, and the year decides, not the company's latest framework:
  -- K3 has the lessee capitalise a finansiellt leasingavtal (BFNAR 2012:1
  -- punkt 20.5), K2 reports every lease as operational (BFNAR 2016:10
  -- punkt 7.10 and 9.4, kommentarerna).
  IF public.fiscal_year_framework(p_company_id, p_fiscal_period_id) IS DISTINCT FROM 'k3' THEN
    RAISE EXCEPTION 'FINANCE_LEASE_NOT_K3' USING ERRCODE = 'PT409',
      HINT = 'Finance leases are capitalised here under K3 kapitel 20, in a fiscal year reported under K3.';
  END IF;

  -- The company's choice against the legal-entity relief (BFNAR 2012:1 punkt 20.29).
  IF v_chosen IS NOT TRUE THEN
    RAISE EXCEPTION 'FINANCE_LEASE_NOT_ENABLED' USING ERRCODE = 'PT409',
      HINT = 'The company reports its finance leases as operational (K3 20.29).';
  END IF;

  IF p_year_end_entry_id IS NOT NULL THEN
    PERFORM 1
       FROM public.journal_entries je
      WHERE je.id = p_year_end_entry_id
        AND je.company_id = p_company_id
        AND je.fiscal_period_id = p_fiscal_period_id
        AND je.entry_date = v_period_end
        AND je.status = 'draft'
        AND je.source_type = 'year_end'
      FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Valid finance lease year-end draft not found: %', p_year_end_entry_id
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Nothing to post records no year. The record is what stops a second
  -- posting of the year; one with nothing in it would shut the year, and a
  -- lease added later that begins in it could never be booked.
  IF jsonb_array_length(p_starts) = 0 AND p_year_end_entry_id IS NULL THEN
    RETURN;
  END IF;

  -- The year is recorded before any number is drawn: a second booking of the
  -- year (a retry, a double click) stops here, and a refusal below rolls the
  -- record back with every verifikat.
  INSERT INTO public.finance_lease_postings (company_id, fiscal_period_id, journal_entry_id)
  VALUES (p_company_id, p_fiscal_period_id, p_year_end_entry_id)
  ON CONFLICT (company_id, fiscal_period_id) DO NOTHING;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCE_LEASE_YEAR_ALREADY_POSTED' USING ERRCODE = 'PT409';
  END IF;

  FOR v_start IN
    SELECT (e.v ->> 'lease_id')::uuid AS lease_id, (e.v ->> 'entry_id')::uuid AS start_entry_id
      FROM jsonb_array_elements(p_starts) WITH ORDINALITY AS e(v, ord)
     ORDER BY e.ord
  LOOP
    SELECT fl.*
      INTO v_lease
      FROM public.finance_leases fl
     WHERE fl.id = v_start.lease_id
       AND fl.company_id = p_company_id
       FOR UPDATE;

    -- Removed, or its start booked, since the year was computed.
    IF NOT FOUND OR v_lease.initial_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'FINANCE_LEASE_STALE' USING ERRCODE = 'PT409',
        HINT = 'A lease was removed or its start booked since the year was computed.';
    END IF;

    IF v_lease.start_date < v_period_start OR v_lease.start_date > v_period_end THEN
      RAISE EXCEPTION 'Finance lease % does not start in fiscal period %', v_start.lease_id, p_fiscal_period_id
        USING ERRCODE = '22023';
    END IF;

    IF v_company_lock_date IS NOT NULL AND v_lease.start_date <= v_company_lock_date THEN
      RAISE EXCEPTION 'Bookkeeping is locked through %', v_company_lock_date
        USING ERRCODE = '23514';
    END IF;

    PERFORM 1
       FROM public.journal_entries je
      WHERE je.id = v_start.start_entry_id
        AND je.company_id = p_company_id
        AND je.fiscal_period_id = p_fiscal_period_id
        AND je.entry_date = v_lease.start_date
        AND je.status = 'draft'
        AND je.source_type = 'system'
      FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Valid finance lease start draft not found: %', v_start.start_entry_id
        USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
      SELECT 1
        FROM public.journal_entry_lines l
       WHERE l.journal_entry_id = v_start.start_entry_id
         AND l.account_number NOT IN (
           v_lease.asset_account, v_lease.accumulated_depreciation_account, v_lease.liability_account,
           v_lease.lease_cost_account, v_lease.interest_account, v_lease.accrued_interest_account,
           v_lease.depreciation_account, coalesce(v_lease.direct_cost_account, v_lease.lease_cost_account)
         )
    ) THEN
      RAISE EXCEPTION 'The finance lease start draft books an account outside the lease''s accounts'
        USING ERRCODE = '23514';
    END IF;

    SELECT committed.voucher_number
      INTO v_voucher_number
      FROM public.commit_journal_entry(
        p_company_id,
        v_start.start_entry_id,
        'user_accept',
        NULL,
        p_actor_type,
        p_actor_label
      ) AS committed;

    UPDATE public.finance_leases fl
       SET initial_entry_id = v_start.start_entry_id
     WHERE fl.id = v_start.lease_id;

    RETURN QUERY SELECT v_start.start_entry_id, v_voucher_number;
  END LOOP;

  -- Every lease that began by balansdagen has its start booked now. One that
  -- does not was registered, or moved into the year, after the year-end
  -- adjustment was computed, and the adjustment leaves it out.
  IF EXISTS (
    SELECT 1
      FROM public.finance_leases fl
     WHERE fl.company_id = p_company_id
       AND fl.start_date <= v_period_end
       AND fl.initial_entry_id IS NULL
  ) THEN
    RAISE EXCEPTION 'FINANCE_LEASE_STALE' USING ERRCODE = 'PT409',
      HINT = 'A lease that began by the end of the fiscal year has no booked start.';
  END IF;

  IF p_year_end_entry_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
        FROM public.journal_entry_lines l
       WHERE l.journal_entry_id = p_year_end_entry_id
         AND NOT EXISTS (
           SELECT 1
             FROM public.finance_leases fl
            WHERE fl.company_id = p_company_id
              AND fl.start_date <= v_period_end
              AND l.account_number IN (
                fl.asset_account, fl.accumulated_depreciation_account, fl.liability_account,
                fl.lease_cost_account, fl.interest_account, fl.accrued_interest_account, fl.depreciation_account
              )
         )
    ) THEN
      RAISE EXCEPTION 'The finance lease year-end draft books an account outside the leases'' accounts'
        USING ERRCODE = '23514';
    END IF;

    SELECT committed.voucher_number
      INTO v_voucher_number
      FROM public.commit_journal_entry(
        p_company_id,
        p_year_end_entry_id,
        'user_accept',
        NULL,
        p_actor_type,
        p_actor_label
      ) AS committed;

    RETURN QUERY SELECT p_year_end_entry_id, v_voucher_number;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.commit_finance_lease_year(uuid, uuid, jsonb, uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.commit_finance_lease_year(uuid, uuid, jsonb, uuid, text, text)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.commit_finance_lease_year(uuid, uuid, jsonb, uuid, text, text) IS
  'Atomically books a fiscal year of the lessee''s finansiella leasingavtal (K3 kapitel 20): records the year in finance_lease_postings first, then numbers each new lease''s start draft and links it (finance_leases.initial_entry_id), then the year-end draft. K3 years only; a second booking of the year is refused before any number is drawn, and a call with nothing to post records no year. Voucher numbering is delegated to commit_journal_entry.';

-- =============================================================================
-- 2. finance_leases.initial_entry_id: the booking's own
-- =============================================================================
-- SECURITY INVOKER on purpose: current_user is the role that wrote the row.
-- Inside commit_finance_lease_year it is the function's owner, and the foreign
-- key's ON DELETE SET NULL (a destructive path removing the verifikat) runs
-- as the table's owner, so both pass; a session (authenticated, anon) never
-- sets, moves or clears the link.
CREATE FUNCTION public.guard_finance_lease_initial_entry()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    RAISE EXCEPTION 'A finance lease''s start is linked only when it is booked'
      USING ERRCODE = '42501',
            DETAIL = format('finance lease %s: initial_entry_id is written by commit_finance_lease_year only', NEW.id),
            HINT = 'POST /api/bookkeeping/finance-leases/book';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_finance_lease_initial_entry() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.guard_finance_lease_initial_entry() IS
  'Refuses a session (authenticated, anon) that sets, moves or clears finance_leases.initial_entry_id: the link to a lease''s booked start is written by commit_finance_lease_year, and cleared only by the foreign key when its verifikat is removed. Without it a booked lease could be unlinked and deleted.';

CREATE TRIGGER guard_finance_lease_initial_entry_insert
  BEFORE INSERT ON public.finance_leases
  FOR EACH ROW
  WHEN (NEW.initial_entry_id IS NOT NULL)
  EXECUTE FUNCTION public.guard_finance_lease_initial_entry();

CREATE TRIGGER guard_finance_lease_initial_entry_update
  BEFORE UPDATE OF initial_entry_id ON public.finance_leases
  FOR EACH ROW
  WHEN (NEW.initial_entry_id IS DISTINCT FROM OLD.initial_entry_id)
  EXECUTE FUNCTION public.guard_finance_lease_initial_entry();

COMMENT ON COLUMN public.finance_leases.initial_entry_id IS
  'The lease''s booked start (K3 20.5), written by commit_finance_lease_year in the transaction that numbers it; a session cannot set, move or clear it (guard_finance_lease_initial_entry). Cleared by the foreign key only when the verifikat is removed.';

-- =============================================================================
-- 3. finance_lease_postings: the year's record is the booking's own
-- =============================================================================
-- commit_finance_lease_year (the owner) writes it; no session does since the
-- register books through that function. Reading stays: the register reads
-- whether a year is booked, and the archive export reads the table.
REVOKE INSERT ON TABLE public.finance_lease_postings FROM authenticated;
DROP POLICY "insert own-company finance_lease_postings" ON public.finance_lease_postings;

NOTIFY pgrst, 'reload schema';
