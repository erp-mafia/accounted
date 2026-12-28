-- An aktieägartillskott that is in the books already can be in the register.
-- pg-test: tests/pg/capital-events.pg.test.ts
--
-- A tillskott could only enter the register by being booked from it. A company
-- that moved in with its books (an SIE import) has its tillskott in the
-- ingående balans, so entering them would have booked them a second time, and
-- the repayment of a villkorat one, with its check against fritt eget kapital
-- (ABL 17:3), had nothing to point at.
--
-- 1. origin, as dividends.origin: register is one the register books itself,
--    ledger is one that was in the ledger before it was entered here. A ledger
--    row is booked from the start and names no verifikat; what it was booked
--    against is not known here, so counter_account is empty for it.
-- 2. The guard: origin never changes, and a ledger row can be cancelled, since
--    it has no verifikat to correct by storno when it was entered wrong. Not
--    while a repayment points at it. Everything else is as in 20261220203500.
--
-- Additive: every existing row is one the register books itself, and the
-- writes of the code served before this pass as they did.

SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.shareholder_contributions
  ADD COLUMN origin text NOT NULL DEFAULT 'register',
  ALTER COLUMN counter_account DROP NOT NULL,
  ADD CONSTRAINT shareholder_contributions_origin_check CHECK (origin IN ('register', 'ledger')),
  ADD CONSTRAINT shareholder_contributions_ledger_shape CHECK (
    CASE origin
      WHEN 'ledger' THEN status <> 'registered' AND journal_entry_id IS NULL AND counter_account IS NULL
      ELSE counter_account IS NOT NULL
    END
  );

COMMENT ON COLUMN public.shareholder_contributions.origin IS
  'register: booked from the register, journal_entry_id names its verifikat. ledger: in the ledger before it was entered here (an imported ingående balans, an earlier verifikat); the register posted nothing for it.';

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
  IF NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'CONTRIBUTION_FROZEN: where a shareholder contribution came from never changes'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'booked' AND NEW.status = 'cancelled' THEN
    IF OLD.origin = 'ledger' THEN
      -- Nothing was posted for it, so there is no verifikat to correct: one
      -- entered wrong is cancelled, unless a repayment points at it.
      v_undone := NOT EXISTS (
        SELECT 1 FROM public.shareholder_contributions r
         WHERE r.repays_contribution_id = OLD.id AND r.company_id = OLD.company_id AND r.status <> 'cancelled');
    ELSE
      -- A contribution names its verifikat while that is a draft. One whose
      -- draft is cancelled for good never posted anything: it is cancelled,
      -- and keeps the name and its figures.
      v_undone := EXISTS (
        SELECT 1 FROM public.journal_entries e
         WHERE e.id = OLD.journal_entry_id AND e.company_id = OLD.company_id AND e.status = 'cancelled');
    END IF;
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

NOTIFY pgrst, 'reload schema';
