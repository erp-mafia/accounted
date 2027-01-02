-- import_sie_chunk: each voucher of a chunk is looked up, and the whole year is
-- no longer read for every chunk.
--
-- Before a chunk is written, each of its vouchers is held against the year: is
-- its place in the import, or its source number, taken by a verifikat with
-- another origin or other content? That was one join on company and year with
-- the two ways of matching as an OR. Statistics treat company and year as
-- independent, so the planner expects one verifikat for any company's year,
-- reads all of the year and compares each of its verifikat with each voucher
-- of the chunk. A year of n vouchers is n / 200 chunks, so the import cost
-- grew with the square of the year: on production the check alone took over
-- three seconds per chunk in a year with tens of thousands of vouchers, and
-- the last chunks of the largest imports took three times the first.
--
-- Now each voucher is looked up by itself, by its place
-- (journal_import_batch_ordinal_idx) and by its number
-- (idx_journal_entries_source_voucher), as sie_append_plan does since
-- 20270101151000. The same check on the same year reads 1 400 blocks in 7 ms.
--
-- The two statements after the check, which find the vouchers of the chunk that
-- are written already, could be planned the same way: an import that has just
-- started is not in the statistics, so it too is expected to have one
-- verifikat. They look each voucher up by its place as well.
--
-- No lookup depends on what the statistics know of the company. The company is
-- given to the number lookup as (SELECT p_company_id), a value the planner does
-- not see: where it saw a company missing from the statistics, as in a database
-- with few companies during a first import, it expected one verifikat in all
-- of it and read the company for every voucher through another index.
--
-- The answer is the same: what makes a conflict is copied unchanged, and the
-- two lookups find every verifikat that can meet it, since each way of matching
-- asks for the key one of them has. The voucher named is still any one of the
-- conflicting.
--
-- The rest of the body is restated from 20261102100600, with the signature,
-- SECURITY DEFINER, search_path and statement_timeout, and CREATE OR REPLACE
-- keeps owner and grants. No journal entry is changed.
--
-- pg-test: tests/pg/sie-import-chunk-conflict-check.pg.test.ts

CREATE OR REPLACE FUNCTION public.import_sie_chunk(p_company_id uuid, p_import_id uuid,
  p_worker_id uuid, p_attempt integer, p_phase text, p_chunk_no integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET statement_timeout = '30s' AS $$
DECLARE v_job public.sie_imports; v_chunk public.sie_import_chunks;
  v_result jsonb; v_bad_source text; v_new jsonb; v_existing jsonb; v_actor_type text;
BEGIN
  v_job := public.lock_sie_execution(p_company_id, p_import_id, p_worker_id, p_attempt);
  SELECT * INTO v_chunk FROM public.sie_import_chunks WHERE import_id = p_import_id
    AND phase = p_phase AND chunk_no = p_chunk_no FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'SIE chunk not found' USING ERRCODE = 'P0002'; END IF;
  IF v_chunk.state = 'completed' THEN RETURN v_chunk.result; END IF;
  -- A lease can expire during a slow transaction. Actual writer slots remain
  -- held until commit/rollback, so expiry cannot increase platform concurrency.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('sie-writer-slot:0', 0)) AND
     NOT pg_try_advisory_xact_lock(hashtextextended('sie-writer-slot:1', 0)) THEN
    RAISE EXCEPTION 'SIE platform write capacity is busy' USING ERRCODE = '55P03';
  END IF;
  IF p_phase NOT IN ('vouchers','finalize') OR p_phase IS NULL OR v_job.job_phase <> p_phase OR
     (p_phase = 'vouchers' AND p_chunk_no <> v_job.chunks_done) OR
     EXISTS (SELECT 1 FROM public.sie_import_chunks WHERE import_id = p_import_id
       AND phase = p_phase AND chunk_no < p_chunk_no AND state <> 'completed') THEN
    RAISE EXCEPTION 'SIE chunk is out of order' USING ERRCODE = '55000';
  END IF;
  -- Private writer receives only frozen, bounded, company-owned payload.
  -- Validate account ownership here even if a service-role caller prepared it.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_chunk.payload) e,
    LATERAL jsonb_array_elements(e->'lines') l
    WHERE NOT EXISTS (SELECT 1 FROM public.chart_of_accounts a WHERE a.company_id = p_company_id
      AND a.account_number = l->>'account_number' AND a.id = (l->>'account_id')::uuid)) THEN
    RAISE EXCEPTION 'SIE account does not belong to company' USING ERRCODE = '42501';
  END IF;
  -- A conflict: the year holds this place in the import, or this source number,
  -- with another origin or other content. Each voucher is looked up by itself,
  -- by its place and by its number. OFFSET 0 keeps the year, the type and the
  -- status out of the lookups: with them in, the planner expects one row for
  -- any company's year, and compares all of the year with all of the chunk.
  -- (SELECT p_company_id) hides which company it is: for one the statistics do
  -- not know, the planner expects one row and reads all of the company instead.
  SELECT e->>'sourceId' INTO v_bad_source
  FROM jsonb_array_elements(v_chunk.payload) e
  CROSS JOIN LATERAL (
    (SELECT x.company_id, x.fiscal_period_id, x.source_type, x.status, x.import_batch_id, x.source_ordinal,
        x.source_voucher_series, x.source_voucher_number, x.source_content_hash
      FROM public.journal_entries x
      WHERE x.import_batch_id = p_import_id AND x.source_ordinal = (e->>'sourceOrdinal')::integer
      OFFSET 0)
    UNION ALL
    (SELECT x.company_id, x.fiscal_period_id, x.source_type, x.status, x.import_batch_id, x.source_ordinal,
        x.source_voucher_series, x.source_voucher_number, x.source_content_hash
      FROM public.journal_entries x
      WHERE x.company_id = (SELECT p_company_id) AND x.source_voucher_series = e->>'sourceSeries'
        AND x.source_voucher_number = (e->>'sourceNumber')::integer
      OFFSET 0)
  ) j
  WHERE j.company_id = p_company_id AND j.fiscal_period_id = v_job.fiscal_period_id
    AND ((j.import_batch_id = p_import_id AND j.source_ordinal = (e->>'sourceOrdinal')::integer)
      OR (j.source_type = 'import' AND j.status = 'posted' AND
        j.source_voucher_series = e->>'sourceSeries' AND j.source_voucher_number = (e->>'sourceNumber')::integer
        AND (v_job.base_import_id IS NULL OR j.import_batch_id = p_import_id OR EXISTS (
          SELECT 1 FROM public.sie_imports b WHERE b.id = j.import_batch_id AND b.company_id = p_company_id
            AND (b.migration_documentation->>'sourceSystem') IS NOT DISTINCT FROM (v_job.manifest->>'source_program')))))
    AND (j.import_batch_id IS DISTINCT FROM p_import_id OR j.source_ordinal IS DISTINCT FROM (e->>'sourceOrdinal')::integer OR
      j.source_content_hash IS DISTINCT FROM encode(extensions.digest((e - 'sieImportId' - 'sourceOrdinal' - 'numberGap')::text,'sha256'),'hex'))
  LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'SIE conflicting voucher %', v_bad_source USING ERRCODE = '23505'; END IF;

  -- What is written already is looked up by place, voucher by voucher (OFFSET 0),
  -- never by comparing all of the import with all of the chunk.
  SELECT coalesce(jsonb_agg(e ORDER BY ord), '[]'::jsonb) INTO v_new
    FROM jsonb_array_elements(v_chunk.payload) WITH ORDINALITY p(e,ord)
    WHERE NOT EXISTS (SELECT 1 FROM public.journal_entries WHERE import_batch_id = p_import_id
      AND source_ordinal = (e->>'sourceOrdinal')::integer OFFSET 0);
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', j.id,'sourceId',e->>'sourceId',
      'sourceOrdinal',j.source_ordinal,'series',j.voucher_series,'voucherNumber',j.voucher_number,'sourceType',j.source_type)), '[]'::jsonb)
    INTO v_existing FROM jsonb_array_elements(v_chunk.payload) e CROSS JOIN LATERAL (
      SELECT x.id, x.source_ordinal, x.voucher_series, x.voucher_number, x.source_type FROM public.journal_entries x
      WHERE x.import_batch_id = p_import_id AND x.source_ordinal = (e->>'sourceOrdinal')::integer OFFSET 0) j;
  -- WHO the chunk's verifikat record as committer: the actor sealed into the
  -- manifest when the import was submitted (the user, key or OAuth client),
  -- not the worker or cron running the chunk. write_sie_job_entries stamps
  -- it from these transaction-local settings, which the audit triggers read
  -- too. A type outside the committed_actor_type list is dropped, never a
  -- reason to fail the chunk; set on every chunk, so nothing carries over.
  v_actor_type := v_job.manifest #>> '{commit_actor,type}';
  IF v_actor_type NOT IN ('user','api_key','mcp_oauth','cron','system','agent_chat','service_account') THEN
    v_actor_type := NULL;
  END IF;
  PERFORM set_config('gnubok.actor_type', coalesce(v_actor_type, ''), true);
  PERFORM set_config('gnubok.actor_label', CASE WHEN v_actor_type IS NULL THEN ''
    ELSE coalesce(left(v_job.manifest #>> '{commit_actor,label}', 200), '') END, true);
  v_result := public.write_sie_job_entries(p_company_id, coalesce(v_job.execution_actor_id, v_job.user_id), v_job.fiscal_period_id, v_new);
  v_result := jsonb_build_object('inserted_entries', v_existing || (v_result->'inserted_entries'));
  UPDATE public.sie_import_chunks SET state = 'completed', result = v_result, completed_at = clock_timestamp()
    WHERE id = v_chunk.id;
  UPDATE public.sie_imports SET transactions_count = transactions_count + jsonb_array_length(v_new),
    chunks_done = chunks_done + CASE WHEN p_phase = 'vouchers' THEN 1 ELSE 0 END,
    job_phase = CASE WHEN p_phase = 'vouchers' AND chunks_done + 1 = chunks_total THEN 'finalize' ELSE job_phase END,
    job_state = CASE WHEN p_phase = 'vouchers' AND chunks_done + 1 = chunks_total THEN 'finalizing' ELSE job_state END,
    consecutive_failures = 0, error_message = NULL
    WHERE id = p_import_id;
  RETURN v_result;
END;
$$;

NOTIFY pgrst, 'reload schema';
