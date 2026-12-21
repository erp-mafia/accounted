-- A bank sweep after a bank sync or a bank file import over imported books
-- that did not finish (a run that threw, an account the matcher never saw, a
-- link that was refused, a bank account not moved onto the books' ledger
-- account) is handed to the retry of the import's own sweep
-- (lib/import/sie-post-import-sweep.ts): the receipt goes back to running with
-- its attempts kept, and the worker cron claims it after ten minutes, as it
-- does a dead claim, within the same five attempts. A retry sweeps the whole
-- history, so it covers the rows the bank sweep left. Nothing else changes:
-- a receipt still running is left to its claim, unless that claim is dead
-- (older than ten minutes, as the claim reads it), and one with no attempt
-- left stays as it is.
-- pg-test: covered-by tests/pg/relink-bank-rows-after-sie-import.pg.test.ts

CREATE FUNCTION public.reopen_sie_import_bank_sweep(p_company_id uuid, p_import_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- attempt stays: the claim that takes it over adds one, so a reopened
  -- receipt is always a retry, also when its first sweep never ran.
  UPDATE public.sie_imports
    SET bank_sweep = jsonb_build_object(
      'state', 'running',
      'started_at', clock_timestamp(),
      'attempt', greatest(coalesce((bank_sweep->>'attempt')::integer, 0), 1))
    WHERE id = p_import_id AND company_id = p_company_id
      AND job_state = 'completed' AND job_kind = 'import'
      AND (bank_sweep IS NULL OR bank_sweep->>'state' = 'done' OR (
        bank_sweep->>'state' = 'running'
        AND (bank_sweep->>'started_at')::timestamptz < clock_timestamp() - interval '10 minutes'))
      AND coalesce((bank_sweep->>'attempt')::integer, 0) < 5;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.reopen_sie_import_bank_sweep(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reopen_sie_import_bank_sweep(uuid, uuid) TO service_role;

COMMENT ON COLUMN public.sie_imports.bank_sweep IS
  'Receipt of the verifikat matcher run that follows a completed SIE import (issue #2835). NULL: not run. {state: running, started_at, attempt}: claimed, or reopened for a bank sweep that did not finish. {state: done, ...SieSweepSummary}: finished. Written only by claim_sie_import_bank_sweep / record_sie_import_bank_sweep / reopen_sie_import_bank_sweep.';
