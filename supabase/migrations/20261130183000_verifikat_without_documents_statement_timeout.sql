-- verifikat_without_documents gets the 30 s budget the SIE import RPCs have.
--
-- With a min_amount the RPC filters, counts and pages on each verifikat's
-- gross amount, so it sums the lines of every verifikat in the window that
-- lacks an underlag before it can answer (20261028103000). Those lines are
-- found verifikat by verifikat through the journal_entry_id index: the lines
-- table has no company column, and the ids are random, so one company's
-- lines are spread over the whole index. When those index pages are not in
-- memory, a window that holds many such verifikat reads them from disk one by
-- one and passes the 8 s role default, while the same call answers in a
-- fraction of that once they are cached. No plan avoids the reads: the total
-- the tool returns is exact, so it needs every amount.
--
-- The answer is unchanged; the call gets the time it needs. Only the path
-- list grows. The body is the current one (20261024101847, with the
-- search_path pinned by 20261130122726, repeated here because CREATE OR
-- REPLACE drops a SET clause it does not restate).
--
-- pg-test: tests/pg/sie-rpc-statement-timeout.pg.test.ts

CREATE OR REPLACE FUNCTION public.pre_request_statement_timeout()
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE v_path text := coalesce(current_setting('request.path', true), '');
BEGIN
  IF v_path ~ '/rpc/(import_sie_chunk|reconcile_sie_import|build_ledger_account_days|rollup_agent_telemetry|verifikat_without_documents)$' THEN
    PERFORM set_config('statement_timeout', '30s', true);
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
