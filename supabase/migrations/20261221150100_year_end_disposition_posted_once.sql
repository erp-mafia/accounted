-- A bokslutsdisposition is posted once, also for two requests at once.
--
-- POST /api/bookkeeping/fiscal-periods/[id]/bokslutsdispositioner computes
-- each disposition from the year's ledger as it reads it (the avsättning to
-- periodiseringsfond from the result and what is already provisioned, the
-- särskild löneskatt from the pension costs less what is already booked, the
-- återföring from the fond balances, the överavskrivning from the reserve)
-- and then posts it, in requests of their own. Two requests at once (a double
-- click on Bokför, two tabs) both read the ledger before either posted and
-- each posted the same disposition: the periodiseringsfond provisioned twice
-- (past the 25 % cap of IL 30 kap. 5 §), the särskild löneskatt booked twice,
-- a fond returned twice. Only bolagsskatt was guarded
-- (uq_year_end_corporate_tax_per_period).
--
-- The route now names what each disposition was computed from: its source_id
-- is a name-based uuid of the fiscal year and the ids of the dispositions so
-- named (year_end verifikat with a source_id other than the year itself),
-- posted or stornoed, the year held when the request read it, taken before
-- the computation. Every disposition posted joins that set, so a request
-- computed after it names another source. Two requests that read the same dispositions name
-- the same one, also when another year_end verifikat (an avskrivning, say)
-- posted between the reads. The route and the lookup below read the
-- source_id, never the description, which an inline rättelse may change.
--
-- refuse_second_year_end_disposition: the step that posts a year_end
-- verifikat named "Bokslutsdisposition: ..." with a source_id other than the
-- year itself (draft to posted, inside commit_journal_entry) is refused while
-- another year_end verifikat with the same source_id is posted or stornoed in
-- the year: PT409 YEAR_END_DISPOSITION_ALREADY_POSTED, the id of the one posted in DETAIL.
-- Read under the company row lock commit_journal_entry takes first, so the
-- second of two postings reads the first once it has committed. A refused
-- posting draws no voucher number; the engine cancels its draft. A stornoed
-- disposition (status reversed) still holds its source: a request computed
-- before it was posted and stornoed is stale and is refused, while one
-- computed after names another source. Bolagsskatt keeps the fiscal
-- year as its source_id and its own index (uq_year_end_corporate_tax_per_period),
-- and the kontantmetod cut-off names the year too: neither is read here.
-- Dispositions posted before this migration have no source_id and are not
-- read. No existing verifikat is read or changed by this migration.
--
-- pg-test: tests/pg/year-end-disposition-posted-once.pg.test.ts

CREATE FUNCTION public.refuse_second_year_end_disposition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_posted uuid;
BEGIN
  -- The company lock every commit takes first; a no-op for
  -- commit_journal_entry, which holds it already.
  PERFORM 1 FROM public.companies WHERE id = NEW.company_id FOR NO KEY UPDATE;

  SELECT je.id INTO v_posted
    FROM public.journal_entries je
   WHERE je.company_id = NEW.company_id
     AND je.fiscal_period_id = NEW.fiscal_period_id
     AND je.source_type = 'year_end'
     AND je.source_id = NEW.source_id
     AND je.status IN ('posted', 'reversed')
     AND je.id <> NEW.id
   ORDER BY je.voucher_number, je.id
   LIMIT 1;

  IF v_posted IS NOT NULL THEN
    RAISE EXCEPTION 'YEAR_END_DISPOSITION_ALREADY_POSTED'
      USING ERRCODE = 'PT409', DETAIL = v_posted::text;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.refuse_second_year_end_disposition() IS
  'BEFORE UPDATE trigger on journal_entries: a year_end verifikat named "Bokslutsdisposition: ..." is not posted while another one with the same source_id (the ledger it was computed from) is posted or stornoed in the fiscal year (PT409 YEAR_END_DISPOSITION_ALREADY_POSTED, the posted one in DETAIL). Read under the company row lock, so two requests computed from the same ledger post one.';

REVOKE ALL ON FUNCTION public.refuse_second_year_end_disposition() FROM PUBLIC, anon, authenticated;

-- lock_timeout: CREATE TRIGGER takes a short table lock on journal_entries.
-- If a long transaction holds it, the migration fails after 5 s and is
-- re-run, instead of queueing every commit behind it (precedent
-- 20261212140100).

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE TRIGGER refuse_second_year_end_disposition
    BEFORE UPDATE OF status ON public.journal_entries
    FOR EACH ROW
    WHEN (OLD.status = 'draft' AND NEW.status = 'posted'
          AND NEW.source_type = 'year_end' AND NEW.source_id IS NOT NULL
          AND NEW.source_id IS DISTINCT FROM NEW.fiscal_period_id
          AND NEW.description LIKE 'Bokslutsdisposition:%')
    EXECUTE FUNCTION public.refuse_second_year_end_disposition();

  COMMENT ON TRIGGER refuse_second_year_end_disposition ON public.journal_entries IS
    'A bokslutsdisposition is posted once per ledger it was computed from: see refuse_second_year_end_disposition().';
END;
$$;
