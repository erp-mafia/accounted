-- A step of a kapitaländring, or an aktieägartillskott, whose verifikat was
-- never posted can be taken back.
-- pg-test: tests/pg/capital-events.pg.test.ts
--
-- Both used to write the id of the verifikat after it was posted. When an
-- answer was lost on the way back (a timeout after the database had
-- committed), the verifikat stood posted with nothing naming it, and the same
-- step or tillskott could be booked a second time; or the step stayed claimed
-- and could never be booked. Dividends had the same fault (20261220193000).
--
-- lib/bolaget/capital/steps.ts now names the verifikat on the row while it is
-- a draft, before it is posted. The one change here lets such a row go back
-- when the draft it names is cancelled, which is final: a cancelled verifikat
-- is never posted. A row whose verifikat is a draft, posted, reversed or
-- cannot be read still never goes back.
--
-- capital_changes_guard is otherwise as in 20261130161200 and
-- shareholder_contributions_guard as in 20261030020000, and the writes of the
-- code served before this pass as they did.

CREATE OR REPLACE FUNCTION public.capital_changes_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_payment_undone boolean := false;
  v_registration_undone boolean := false;
BEGIN
  IF pg_trigger_depth() > 1 OR current_setting('gnubok.allow_delete', true) = 'true' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CAPITAL_CHANGE_APPEND_ONLY: a capital change is cancelled, never deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CAPITAL_CHANGE_APPEND_ONLY: what a capital change is never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A step names its verifikat while that is a draft. One whose draft is
  -- cancelled for good never posted anything, and is taken back by clearing
  -- the name in the same write; nothing else goes back.
  IF OLD.status = 'registered' AND NEW.status = 'decided' AND NEW.registered_on IS NULL
     AND OLD.registration_entry_id IS NOT NULL AND NEW.registration_entry_id IS NULL THEN
    v_registration_undone := EXISTS (
      SELECT 1 FROM public.journal_entries e
       WHERE e.id = OLD.registration_entry_id AND e.company_id = OLD.company_id AND e.status = 'cancelled');
  ELSIF OLD.status = 'decided' AND NEW.status = 'decided'
     AND OLD.payment_entry_id IS NOT NULL AND NEW.payment_entry_id IS NULL THEN
    v_payment_undone := EXISTS (
      SELECT 1 FROM public.journal_entries e
       WHERE e.id = OLD.payment_entry_id AND e.company_id = OLD.company_id AND e.status = 'cancelled');
  END IF;
  IF OLD.status IN ('registered', 'cancelled') AND NEW.status IS DISTINCT FROM OLD.status AND NOT v_registration_undone THEN
    RAISE EXCEPTION 'CAPITAL_CHANGE_FROZEN: a % capital change keeps its status', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;
  -- Once money was booked or the change registered, the figures stay.
  IF (OLD.payment_entry_id IS NOT NULL OR OLD.status = 'registered') AND (
       NEW.decided_on IS DISTINCT FROM OLD.decided_on
       OR NEW.share_count IS DISTINCT FROM OLD.share_count
       OR NEW.share_capital_amount IS DISTINCT FROM OLD.share_capital_amount
       OR NEW.price_per_share IS DISTINCT FROM OLD.price_per_share
       OR NEW.premium_amount IS DISTINCT FROM OLD.premium_amount
       OR NEW.premium_bound_amount IS DISTINCT FROM OLD.premium_bound_amount
       OR NEW.source_account IS DISTINCT FROM OLD.source_account
       OR NEW.purpose IS DISTINCT FROM OLD.purpose
       OR NEW.target_account IS DISTINCT FROM OLD.target_account
       OR (OLD.payment_entry_id IS NOT NULL AND NOT v_payment_undone AND NEW.payment_entry_id IS DISTINCT FROM OLD.payment_entry_id)
       OR (OLD.registration_entry_id IS NOT NULL AND NOT v_registration_undone AND NEW.registration_entry_id IS DISTINCT FROM OLD.registration_entry_id)
       OR (OLD.registered_on IS NOT NULL AND NOT v_registration_undone AND NEW.registered_on IS DISTINCT FROM OLD.registered_on)) THEN
    RAISE EXCEPTION 'CAPITAL_CHANGE_FROZEN: a booked capital change keeps its figures; correct the verifikat by storno'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.capital_changes_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.shareholder_contributions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_undone boolean := false;
BEGIN
  IF pg_trigger_depth() > 1 OR current_setting('gnubok.allow_delete', true) = 'true' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CONTRIBUTION_APPEND_ONLY: a shareholder contribution is cancelled, never deleted'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A contribution names its verifikat while that is a draft. One whose draft
  -- is cancelled for good never posted anything: it is cancelled, and keeps
  -- the name and its figures.
  IF OLD.status = 'booked' AND NEW.status = 'cancelled' THEN
    v_undone := EXISTS (
      SELECT 1 FROM public.journal_entries e
       WHERE e.id = OLD.journal_entry_id AND e.company_id = OLD.company_id AND e.status = 'cancelled');
  END IF;
  IF OLD.status = 'booked' AND (
       NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.party_id IS DISTINCT FROM OLD.party_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.repays_contribution_id IS DISTINCT FROM OLD.repays_contribution_id
       OR NEW.promised_on IS DISTINCT FROM OLD.promised_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.conditional IS DISTINCT FROM OLD.conditional
       OR NEW.counter_account IS DISTINCT FROM OLD.counter_account
       OR NEW.journal_entry_id IS DISTINCT FROM OLD.journal_entry_id
       OR (NEW.status IS DISTINCT FROM OLD.status AND NOT v_undone)
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
    RAISE EXCEPTION 'CONTRIBUTION_FROZEN: a booked shareholder contribution keeps its figures; correct the verifikat by storno'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'cancelled' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'CONTRIBUTION_FROZEN: a cancelled shareholder contribution stays cancelled'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.shareholder_contributions_guard() FROM PUBLIC, anon, authenticated;
