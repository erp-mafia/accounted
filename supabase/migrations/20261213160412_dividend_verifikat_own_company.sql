-- A dividend names verifikat of its own company: its decision, its payout and
-- the stornos that cancelled them.
-- pg-test: tests/pg/capital-events.pg.test.ts
--
-- The register looks each one up within the company before it links it
-- (lib/bolaget/capital/dividends.ts); this trigger holds the same rule for
-- every writer. A trigger and not a key on the pair, as
-- document_attachments_same_company (20261211063050): a key would need one
-- more unique index on journal_entries, the largest table, kept up to date by
-- every booking, for a rule that is asked only when a dividend names a
-- verifikat. dividend_distributions names no verifikat; its dividend and its
-- party are already keys on the pair with company_id.
--
-- Runs as the caller: whoever may write a company's dividend reads every
-- verifikat of that company. Asked when a verifikat or the company of the row
-- changes, so no other change to a dividend is refused, and a verifikat
-- removed under the operator override (ON DELETE SET NULL) passes.
CREATE OR REPLACE FUNCTION public.dividends_verifikat_same_company()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_column text;
  v_entry uuid;
BEGIN
  SELECT named.column_name, named.entry_id
    INTO v_column, v_entry
    FROM (VALUES
      ('decision_entry_id', NEW.decision_entry_id, OLD.decision_entry_id),
      ('payout_entry_id', NEW.payout_entry_id, OLD.payout_entry_id),
      ('decision_reversal_entry_id', NEW.decision_reversal_entry_id, OLD.decision_reversal_entry_id),
      ('payout_reversal_entry_id', NEW.payout_reversal_entry_id, OLD.payout_reversal_entry_id)
    ) AS named (column_name, entry_id, was)
   WHERE named.entry_id IS NOT NULL
     AND (TG_OP = 'INSERT'
          OR named.entry_id IS DISTINCT FROM named.was
          OR NEW.company_id IS DISTINCT FROM OLD.company_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.journal_entries entry
       WHERE entry.id = named.entry_id AND entry.company_id = NEW.company_id
     )
   LIMIT 1;
  IF v_entry IS NOT NULL THEN
    RAISE EXCEPTION 'dividends: % % is not a verifikat of company %', v_column, v_entry, NEW.company_id
      USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

-- A trigger function is never called on its own, and a trigger fires
-- whatever its caller may EXECUTE: as dividends_guard.
REVOKE ALL ON FUNCTION public.dividends_verifikat_same_company() FROM PUBLIC, anon, authenticated;

-- CREATE TRIGGER takes a short table lock. Behind a long transaction the
-- migration fails after 5 s and is run again, instead of queueing every
-- write to dividends behind it.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  CREATE OR REPLACE TRIGGER dividends_verifikat_same_company
    BEFORE INSERT OR UPDATE OF decision_entry_id, payout_entry_id, decision_reversal_entry_id, payout_reversal_entry_id, company_id
    ON public.dividends
    FOR EACH ROW EXECUTE FUNCTION public.dividends_verifikat_same_company();
END;
$$;
