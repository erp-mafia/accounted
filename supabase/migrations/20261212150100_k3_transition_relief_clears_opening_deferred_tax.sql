-- The transition to K3 takes the relief of K3 35.27 after its voucher was
-- reversed.
--
-- A storno of the transition voucher opens the transition again, and the row
-- keeps the opening deferred tax the voucher booked with the differences it
-- was computed from. Turning the relief on then failed on the check
-- k3_transitions_relief_no_deferred_tax (migration 20261031201101): "behöver
-- inte redovisas i ingångsbalansräkningen" (35.27) leaves no opening deferred
-- tax to hold, and guard_k3_transitions lets only commit_k3_transition change
-- those two columns, so no save could clear them.
--
-- guard_k3_transitions, copied whole from migration 20261031201101 (its
-- newest definition), now clears both in the write that turns the relief on.
-- What it refuses is unchanged: the relief of a committed transition, and the
-- two columns set by anything but the commit. The audit log keeps the values
-- cleared.
--
-- pg-test: tests/pg/k3-transition.pg.test.ts

CREATE OR REPLACE FUNCTION public.guard_k3_transitions()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_commit boolean := coalesce(current_setting('gnubok.k3_transition_commit', true), '') = 'on';
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Tenant teardown removes the transition with the company.
    IF current_setting('gnubok.allow_delete', true) = 'true' THEN
      RETURN OLD;
    END IF;
    IF public.k3_transition_is_committed(OLD.journal_entry_id, OLD.committed_at) THEN
      RAISE EXCEPTION 'K3_TRANSITION_COMMITTED' USING ERRCODE = 'PT409',
        HINT = 'Reverse the transition voucher (storno) first.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.asset_transition_splits s WHERE s.transition_id = OLD.id) THEN
      RAISE EXCEPTION 'K3_TRANSITION_HAS_SPLITS' USING ERRCODE = 'PT409',
        HINT = 'Undo the component splits made at the transition first.';
    END IF;
    RETURN OLD;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.fiscal_periods fp
     WHERE fp.id = NEW.fiscal_period_id AND fp.company_id = NEW.company_id
  ) THEN
    RAISE EXCEPTION 'The transition year is not a fiscal year of the company' USING ERRCODE = '23514';
  END IF;

  -- The transition is made in the first K3 year (35.7): that year's own
  -- framework, not the company's latest.
  IF (TG_OP = 'INSERT' OR NEW.fiscal_period_id IS DISTINCT FROM OLD.fiscal_period_id)
     AND public.fiscal_year_framework(NEW.company_id, NEW.fiscal_period_id) IS DISTINCT FROM 'k3' THEN
    RAISE EXCEPTION 'K3_TRANSITION_NOT_K3' USING ERRCODE = 'PT409',
      HINT = 'The transition year must be reported under K3.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT v_commit AND (
      NEW.journal_entry_id IS NOT NULL
      OR NEW.committed_at IS NOT NULL
      OR NEW.opening_deferred_tax <> 0
      OR jsonb_array_length(NEW.deferred_tax_items) > 0
    ) THEN
      RAISE EXCEPTION 'A K3 transition is committed only by commit_k3_transition' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'A K3 transition''s identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF NOT v_commit AND (
    NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id
    OR NEW.committed_at IS DISTINCT FROM OLD.committed_at
    OR NEW.opening_deferred_tax IS DISTINCT FROM OLD.opening_deferred_tax
    OR NEW.deferred_tax_items IS DISTINCT FROM OLD.deferred_tax_items
  ) THEN
    RAISE EXCEPTION 'A K3 transition is committed only by commit_k3_transition' USING ERRCODE = '23514';
  END IF;

  IF NOT v_commit AND public.k3_transition_is_committed(OLD.journal_entry_id, OLD.committed_at) THEN
    -- The notes (relief rules, principles) stay editable; what was booked
    -- does not.
    IF NEW.fiscal_period_id IS DISTINCT FROM OLD.fiscal_period_id
       OR NEW.deferred_tax_relief IS DISTINCT FROM OLD.deferred_tax_relief THEN
      RAISE EXCEPTION 'K3_TRANSITION_COMMITTED' USING ERRCODE = 'PT409',
        HINT = 'Reverse the transition voucher (storno) first.';
    END IF;
  END IF;

  IF NEW.fiscal_period_id IS DISTINCT FROM OLD.fiscal_period_id
     AND EXISTS (SELECT 1 FROM public.asset_transition_splits s WHERE s.transition_id = OLD.id) THEN
    RAISE EXCEPTION 'K3_TRANSITION_HAS_SPLITS' USING ERRCODE = 'PT409',
      HINT = 'Undo the component splits made at the transition first.';
  END IF;

  -- K3 35.27: the relief leaves no deferred tax in the opening balance. A
  -- transition whose voucher was reversed is open again and still holds the
  -- opening deferred tax it booked: choosing the relief clears it here, in
  -- the same write. A committed one never gets here (K3_TRANSITION_COMMITTED
  -- above).
  IF NEW.deferred_tax_relief AND NOT OLD.deferred_tax_relief THEN
    NEW.opening_deferred_tax := 0;
    NEW.deferred_tax_items := '[]'::jsonb;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_k3_transitions() FROM PUBLIC, anon, authenticated;
