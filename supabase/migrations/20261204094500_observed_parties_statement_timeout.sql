-- get_observed_parties gets the 30 s budget the SIE import RPCs have.
--
-- pg-test: tests/pg/sie-rpc-statement-timeout.pg.test.ts
--
-- The party suggestions (lib/parties/suggest.ts) rank every key of a
-- company's whole history: after an SIE import, and when someone refreshes
-- the counterparts on the Parter page. Ranking by money needs the
-- result-account amounts of every voucher, and those live only on the lines.
-- The lines carry no company column and voucher ids are random, so the
-- statement probes the lines' (journal_entry_id, account_number) index once
-- per voucher (20261119223000), and one company's probes land on index
-- pages spread over the whole index. Its plan reads no CTE again per row
-- (20261126011500), so the probes are the call's cost. With those pages
-- cached the call ends well inside the 8 s role default. Right after a
-- large import they are not cached, the call reads them from disk one by
-- one and passes it, and no party is suggested. No plan over the lines
-- avoids those reads, as for verifikat_without_documents (20261130183000):
-- the ranking is exact, so it needs every amount.
--
-- The answer is unchanged; the call gets the time it needs. Only the path
-- list grows: get_observed_parties itself is not restated. The hook's body is
-- the current one (20261201170100) with get_observed_parties added, its
-- search_path repeated because CREATE OR REPLACE drops a SET clause it does
-- not restate.

CREATE OR REPLACE FUNCTION public.pre_request_statement_timeout()
RETURNS void
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE v_path text := coalesce(current_setting('request.path', true), '');
BEGIN
  IF v_path ~ '/rpc/(import_sie_chunk|reconcile_sie_import|build_ledger_account_days|rollup_agent_telemetry|verifikat_without_documents|fill_ledger_entry_sums|get_observed_parties)$' THEN
    PERFORM set_config('statement_timeout', '30s', true);
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
