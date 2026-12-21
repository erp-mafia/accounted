-- A nedskrivning or its reversal is posted once, also for two requests at once.
--
-- postValueAdjustment (lib/bokslut/assets/value-adjustment-service.ts) plans
-- the write-down from the asset's carrying amount as it reads it (the
-- carrying amount down to the återvinningsvärde the user states, K3 27.2),
-- inserts the draft and then posts it through commit_asset_value_adjustment,
-- in requests of their own. Two requests at once (a double click, two tabs,
-- the app beside the API) both planned from the carrying amount before
-- either posted, and each posted the full write-down: an asset carried at
-- 1 000 000 kr and written down to a recoverable amount of 700 000 kr ended
-- at 400 000 kr. The function holds the asset row lock, but it only checks
-- that an amount does not exceed the carrying amount or the write-down
-- outstanding, which the second still met.
--
-- refuse_second_value_adjustment refuses a value adjustment row (PT409
-- VALUE_ADJUSTMENT_ALREADY_POSTED) when its plan cannot have seen an
-- adjustment of the asset that is posted:
--   1. one was posted after this voucher's draft was inserted. The plan is
--      made before the draft, so it did not see that one: two requests at
--      once whose drafts both exist before either starts to post, whatever
--      recoverable amounts they state. A posting that started before the
--      other draft was inserted and commits after it is not caught here
--      (its row carries its transaction's start time).
--   2. the latest posted adjustment voucher of the asset is the same plan
--      (the same kind, balansdag, recoverable amount and amount) and the
--      company has booked nothing since. A plan made after it posted starts
--      from the carrying amount it left, so the same assessment gives another
--      amount or none: the same request sent twice, also when the second
--      drafts after the first has posted. A storno or a depreciation booked
--      since moves the carrying amount, and the rule then stands aside.
-- A revised assessment planned after the first posted, an adjustment after a
-- reversal of it, a write-down after an earlier one was stornoed, and a
-- stornoed adjustment are not refused. The second request waits on the asset row lock
-- commit_asset_value_adjustment takes and reads the first once it has
-- committed; the refusal rolls back its whole transaction, the voucher
-- number it drew included, and the engine cancels its draft.
-- commit_asset_value_adjustment itself is not changed. No existing row is
-- read or changed by this migration.
--
-- pg-test: tests/pg/value-adjustment-posted-once.pg.test.ts

CREATE FUNCTION public.refuse_second_value_adjustment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_drafted timestamptz;
  v_amount numeric;
  v_latest_entry uuid;
  v_latest_kind text;
  v_latest_date date;
  v_latest_recoverable numeric;
  v_latest_amount numeric;
  v_latest_at timestamptz;
BEGIN
  SELECT d.created_at INTO v_drafted
    FROM public.journal_entries d
   WHERE d.id = NEW.journal_entry_id;

  -- What this voucher books in all (commit_asset_value_adjustment has
  -- checked that its lines book exactly the amount).
  SELECT coalesce(sum(l.debit_amount), 0) INTO v_amount
    FROM public.journal_entry_lines l
   WHERE l.journal_entry_id = NEW.journal_entry_id;

  IF EXISTS (
    SELECT 1
      FROM public.asset_value_adjustments v
      JOIN public.journal_entries je ON je.id = v.journal_entry_id AND je.status = 'posted'
     WHERE v.asset_id = NEW.asset_id
       AND v.journal_entry_id <> NEW.journal_entry_id
       AND v.created_at > v_drafted
  ) THEN
    RAISE EXCEPTION 'VALUE_ADJUSTMENT_ALREADY_POSTED' USING ERRCODE = 'PT409';
  END IF;

  SELECT v.journal_entry_id, v.kind, v.adjustment_date, v.recoverable_amount, v.created_at
    INTO v_latest_entry, v_latest_kind, v_latest_date, v_latest_recoverable, v_latest_at
    FROM public.asset_value_adjustments v
    JOIN public.journal_entries je ON je.id = v.journal_entry_id AND je.status = 'posted'
   WHERE v.asset_id = NEW.asset_id
     AND v.journal_entry_id <> NEW.journal_entry_id
   ORDER BY v.created_at DESC, je.voucher_number DESC
   LIMIT 1;

  SELECT coalesce(sum(v.amount), 0) INTO v_latest_amount
    FROM public.asset_value_adjustments v
   WHERE v.journal_entry_id = v_latest_entry;

  IF v_latest_entry IS NOT NULL
     AND v_latest_kind = NEW.kind
     AND v_latest_date = NEW.adjustment_date
     AND v_latest_recoverable = NEW.recoverable_amount
     AND abs(v_latest_amount - v_amount) < 0.005
     -- Nothing else of the company booked since: a storno or a depreciation
     -- after it moves the carrying amount, and the same plan is then right.
     AND NOT EXISTS (
       SELECT 1
         FROM public.journal_entries o
        WHERE o.company_id = NEW.company_id
          AND o.id NOT IN (v_latest_entry, NEW.journal_entry_id)
          AND o.status IN ('posted', 'reversed')
          AND o.created_at > v_latest_at
     ) THEN
    RAISE EXCEPTION 'VALUE_ADJUSTMENT_ALREADY_POSTED' USING ERRCODE = 'PT409';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.refuse_second_value_adjustment() IS
  'BEFORE INSERT trigger on asset_value_adjustments: refuses a row whose plan cannot have seen a posted adjustment of the asset (one posted after its draft was inserted, or the latest posted adjustment voucher being the same plan: kind, balansdag, recoverable amount and amount), PT409 VALUE_ADJUSTMENT_ALREADY_POSTED, so two requests planned from the same carrying amount post one write-down.';

REVOKE ALL ON FUNCTION public.refuse_second_value_adjustment() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER refuse_second_value_adjustment
  BEFORE INSERT ON public.asset_value_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.refuse_second_value_adjustment();

COMMENT ON TRIGGER refuse_second_value_adjustment ON public.asset_value_adjustments IS
  'A nedskrivning or reversal is posted once per plan: see refuse_second_value_adjustment().';
