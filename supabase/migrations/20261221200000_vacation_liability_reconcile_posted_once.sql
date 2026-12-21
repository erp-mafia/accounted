-- A semesterlöneskuld reconcile is posted once, also for two requests at once.
--
-- Stäm av semesterlöneskuld (POST /api/salary/vacation-liability/reconcile,
-- the v1 door, the MCP tool and the switch to booking method 'remeasure')
-- reads what 2920 and 2940 hold, computes the difference to the
-- semesterlöneskuld and posts it, in requests of their own. Two requests at
-- once (a double click, two tabs, an agent beside the page) both read the
-- books before either posted and each posted the difference, so 2920 and
-- 2940 moved twice and the balance sheet stood wrong until the next
-- reconcile.
--
-- The service now names what each reconcile was computed from: its source_id
-- is a name-based uuid of the company and the ids of the reconcile verifikat
-- (salary_payment verifikat whose source_id names neither a salary run nor a
-- semesterårsavslut of the company), posted or stornoed, the company held
-- when the request read it, taken before the computation. Every reconcile
-- posted joins that set, so a request computed after it names another
-- source. Two requests that read the same set name the same one, whatever
-- dates they reconcile at, also when a salary run posted between the reads.
-- The service and the lookup below read the source_id, never the
-- description, which an inline rättelse may change on a posted verifikat.
--
-- refuse_second_vacation_liability_reconcile: the step that posts a
-- salary_payment verifikat named "Semesterlöneskuld per ..." with a source_id
-- (draft to posted, inside commit_journal_entry) is refused while another
-- salary_payment verifikat of the company with the same source_id is posted
-- or stornoed: PT409 VACATION_LIABILITY_RECONCILE_ALREADY_POSTED, the id of
-- the one posted in DETAIL. Read under the company row lock
-- commit_journal_entry takes first, so the second of two postings reads the
-- first once it has committed. A refused posting draws no voucher number; the
-- engine cancels its draft. A stornoed reconcile (status reversed) still
-- holds its source: a request computed before it was posted and stornoed is
-- stale and is refused, while one computed after names another source.
-- A salary run's verifikat are never "Semesterlöneskuld per ...".
--
-- refuse_vacation_liability_reconcile_draft_rename: the posting is told by
-- its description, so a reconcile draft keeps it until it is posted or
-- cancelled. A draft left behind and renamed would otherwise post beside the
-- reconcile that holds its source. PT409
-- VACATION_LIABILITY_RECONCILE_DRAFT_RENAMED; the draft can still be cancelled.
--
-- The reconciles posted before this deploy carry a random source_id no later
-- reconcile names. No existing verifikat is read or changed by this
-- migration, and no function the running code calls is changed.
--
-- pg-test: tests/pg/vacation-liability-reconcile-posted-once.pg.test.ts

CREATE FUNCTION public.refuse_second_vacation_liability_reconcile()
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
     AND je.source_type = 'salary_payment'
     AND je.source_id = NEW.source_id
     AND je.status IN ('posted', 'reversed')
     AND je.id <> NEW.id
   ORDER BY je.voucher_number, je.id
   LIMIT 1;

  IF v_posted IS NOT NULL THEN
    RAISE EXCEPTION 'VACATION_LIABILITY_RECONCILE_ALREADY_POSTED'
      USING ERRCODE = 'PT409', DETAIL = v_posted::text;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.refuse_second_vacation_liability_reconcile() IS
  'BEFORE UPDATE trigger on journal_entries: a salary_payment verifikat named "Semesterlöneskuld per ..." is not posted while another salary_payment verifikat of the company with the same source_id (the reconciles it was computed from) is posted or stornoed (PT409 VACATION_LIABILITY_RECONCILE_ALREADY_POSTED, the posted one in DETAIL). Read under the company row lock, so two requests computed from the same books post one.';

REVOKE ALL ON FUNCTION public.refuse_second_vacation_liability_reconcile() FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.refuse_vacation_liability_reconcile_draft_rename()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'VACATION_LIABILITY_RECONCILE_DRAFT_RENAMED'
    USING ERRCODE = 'PT409', DETAIL = OLD.id::text;
END;
$$;

COMMENT ON FUNCTION public.refuse_vacation_liability_reconcile_draft_rename() IS
  'BEFORE UPDATE trigger on journal_entries: a semesterlöneskuld reconcile draft (salary_payment, a source_id, named "Semesterlöneskuld per ...") keeps its description, which refuse_second_vacation_liability_reconcile reads at its posting (PT409 VACATION_LIABILITY_RECONCILE_DRAFT_RENAMED).';

REVOKE ALL ON FUNCTION public.refuse_vacation_liability_reconcile_draft_rename() FROM PUBLIC, anon, authenticated;

-- lock_timeout: CREATE TRIGGER takes a short table lock on journal_entries.
-- If a long transaction holds it, the migration fails after 5 s and is
-- re-run, instead of queueing every commit behind it (precedent
-- 20261212140100).

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  CREATE TRIGGER refuse_second_vacation_liability_reconcile
    BEFORE UPDATE OF status ON public.journal_entries
    FOR EACH ROW
    WHEN (OLD.status = 'draft' AND NEW.status = 'posted'
          AND NEW.source_type = 'salary_payment' AND NEW.source_id IS NOT NULL
          AND (OLD.description LIKE 'Semesterlöneskuld per %' OR NEW.description LIKE 'Semesterlöneskuld per %'))
    EXECUTE FUNCTION public.refuse_second_vacation_liability_reconcile();

  COMMENT ON TRIGGER refuse_second_vacation_liability_reconcile ON public.journal_entries IS
    'A semesterlöneskuld reconcile is posted once per set of reconciles it was computed from: see refuse_second_vacation_liability_reconcile().';

  CREATE TRIGGER refuse_vacation_liability_reconcile_draft_rename
    BEFORE UPDATE OF description ON public.journal_entries
    FOR EACH ROW
    WHEN (OLD.status = 'draft' AND NEW.status = 'draft'
          AND OLD.source_type = 'salary_payment' AND OLD.source_id IS NOT NULL
          AND OLD.description LIKE 'Semesterlöneskuld per %'
          AND NEW.description IS DISTINCT FROM OLD.description)
    EXECUTE FUNCTION public.refuse_vacation_liability_reconcile_draft_rename();

  COMMENT ON TRIGGER refuse_vacation_liability_reconcile_draft_rename ON public.journal_entries IS
    'A semesterlöneskuld reconcile draft keeps its description until it is posted: see refuse_vacation_liability_reconcile_draft_rename().';
END;
$$;
