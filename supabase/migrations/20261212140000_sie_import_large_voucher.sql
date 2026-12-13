-- An SIE import takes a verifikation of up to 20 000 rows.
--
-- The import job (20260911140523) writes the file in chunks of at most 2 000
-- rows, and a voucher is never split between two chunks. That made the chunk
-- size a limit on the source's own verifikationer: a valid SIE4 file with one
-- larger voucher (a year's till or payout summary) was refused whole, which
-- the import before the job never did.
--
-- A voucher over the chunk budget now travels alone, up to 20 000 rows. The
-- budget for a chunk of several vouchers is unchanged, so every file that
-- imports today is cut exactly as before.
--
-- The two batch stornos cut their work at the same 2 000 rows and raised on a
-- larger voucher; they take it alone as well, so what can be imported can be
-- undone.
--
-- pg-test: covered-by src/lib/import/__tests__/sie-job.pg.test.ts, tests/pg/sie-duplicate-repair.pg.test.ts

-- A checkpoint holds one chunk or one group of source vouchers, so it must
-- hold the largest voucher. NOT VALID: every stored row meets the old, lower
-- cap, and the scan would hold the table.
ALTER TABLE public.sie_import_chunks DROP CONSTRAINT IF EXISTS sie_import_chunks_payload_check;
ALTER TABLE public.sie_import_chunks ADD CONSTRAINT sie_import_chunks_payload_check
  CHECK (octet_length(payload::text) <= 12000000) NOT VALID;

-- Rebuilt from 20260911140523_sie_import_chunk_writer.sql (the latest
-- definition). Changed: the payload cap and the row budget of a lone voucher.
CREATE OR REPLACE FUNCTION public.save_sie_import_chunk(p_company_id uuid, p_import_id uuid,
  p_worker_id uuid, p_attempt integer, p_phase text, p_chunk_no integer,
  p_payload jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_job public.sie_imports; v_existing public.sie_import_chunks; v_hash text;
BEGIN
  v_job := public.lock_sie_execution(p_company_id, p_import_id, p_worker_id, p_attempt);
  IF v_job.job_phase <> 'prepare' OR p_phase NOT IN ('prepare','vouchers','finalize') OR p_phase IS NULL OR
     p_chunk_no IS NULL OR p_chunk_no < 0 OR jsonb_typeof(p_payload) IS DISTINCT FROM 'array' OR
     octet_length(p_payload::text) > 12000000 THEN
    RAISE EXCEPTION 'Invalid SIE preparation checkpoint' USING ERRCODE = '22023';
  END IF;
  IF p_phase IN ('vouchers','finalize') AND (
    jsonb_array_length(p_payload) > 200 OR
    (SELECT coalesce(sum(jsonb_array_length(e->'lines')),0) FROM jsonb_array_elements(p_payload) e) >
      CASE WHEN jsonb_array_length(p_payload) = 1 THEN 20000 ELSE 2000 END OR
    EXISTS (SELECT 1 FROM jsonb_array_elements(p_payload) e
      WHERE jsonb_typeof(e->'lines') IS DISTINCT FROM 'array' OR
        e->>'sieImportId' IS DISTINCT FROM p_import_id::text OR
        e->>'sourceOrdinal' IS NULL OR (e->>'sourceOrdinal')::integer < 0 OR
        coalesce(e->>'sourceType','') NOT IN ('import','opening_balance'))
  ) THEN RAISE EXCEPTION 'SIE chunk exceeds its limits or has invalid provenance' USING ERRCODE = '22023'; END IF;
  v_hash := encode(extensions.digest(p_payload::text, 'sha256'), 'hex');
  SELECT * INTO v_existing FROM public.sie_import_chunks WHERE import_id = p_import_id
    AND phase = p_phase AND chunk_no = p_chunk_no;
  IF FOUND THEN
    IF v_existing.payload_hash <> v_hash THEN
      RAISE EXCEPTION 'SIE preparation retry changed payload' USING ERRCODE = '23505';
    END IF;
    RETURN;
  END IF;
  INSERT INTO public.sie_import_chunks(import_id, company_id, user_id, phase, chunk_no, payload, payload_hash)
    VALUES(p_import_id, p_company_id, v_job.user_id, p_phase, p_chunk_no, p_payload, v_hash);
END;
$$;

-- Rebuilt from 20261119020000_sie_undo_releases_invoice_links.sql (the latest
-- definition). Changed: the batch takes its first voucher whatever its size.
CREATE OR REPLACE FUNCTION public.undo_sie_import_chunk(p_company_id uuid,p_import_id uuid,p_worker_id uuid,p_attempt integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET statement_timeout = '30s' AS $$
DECLARE v_job public.sie_imports; v_actor uuid; v_ids uuid[]; v_receipt jsonb;
  v_first integer; v_links uuid[]; v_renames public.sie_import_chunks; v_replaced boolean;
BEGIN
  v_job := public.lock_sie_execution(p_company_id,p_import_id,p_worker_id,p_attempt);
  IF v_job.job_phase <> 'undo' OR v_job.job_kind <> 'import' THEN RAISE EXCEPTION 'SIE job is not undoing'; END IF;
  v_actor := coalesce(v_job.execution_actor_id,v_job.user_id);
  -- WHO: the actor that asked for the undo (request_sie_import_undo), for
  -- the stornos below and, through the GUCs commit_journal_entry sets, for
  -- every audit row this chunk writes. An undo requested before
  -- 20261016005200 recorded none: NULL, as before.
  PERFORM set_config('gnubok.actor_type', coalesce(v_job.undo_actor_type, ''), true);
  PERFORM set_config('gnubok.actor_label', CASE WHEN v_job.undo_actor_type IS NULL THEN ''
    ELSE coalesce(v_job.undo_actor_label, '') END, true);
  IF NOT pg_try_advisory_xact_lock(hashtextextended('sie-writer-slot:0',0)) AND
     NOT pg_try_advisory_xact_lock(hashtextextended('sie-writer-slot:1',0)) THEN
    RAISE EXCEPTION 'SIE platform write capacity is busy' USING ERRCODE = '55P03';
  END IF;
  -- Bound both header and line work. A voucher is never split: one larger
  -- than the budget is reversed alone (its total is its own count).
  WITH candidates AS (
    SELECT j.id,j.source_ordinal,(SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id = j.id) n
    FROM public.journal_entries j WHERE j.import_batch_id = p_import_id AND j.company_id = p_company_id
      AND j.status = 'posted' ORDER BY j.source_ordinal LIMIT 500
  ), sized AS (SELECT *,sum(n) OVER (ORDER BY source_ordinal) total FROM candidates)
  SELECT array_agg(id ORDER BY source_ordinal),min(source_ordinal) INTO v_ids,v_first FROM sized WHERE total <= 2000 OR total = n;
  IF coalesce(cardinality(v_ids),0) = 0 THEN
    IF EXISTS (SELECT 1 FROM public.journal_entries WHERE import_batch_id = p_import_id AND status = 'posted') THEN
      RAISE EXCEPTION 'SIE undo left a posted voucher behind';
    END IF;
    -- Restore names only while they still equal this import's write; preserve
    -- subsequent user edits. Each batch of at most 100 names has a receipt.
    SELECT c.* INTO v_renames FROM public.sie_import_chunks c WHERE c.import_id = p_import_id
      AND c.phase = 'prepare' AND ((c.chunk_no >= 50000 AND c.chunk_no < 60000) OR (c.chunk_no >= 70000 AND c.chunk_no < 80000))
      AND NOT EXISTS (SELECT 1 FROM public.sie_import_chunks u WHERE u.import_id = p_import_id
        AND u.phase = 'undo' AND u.chunk_no = 100000+c.chunk_no)
      ORDER BY c.chunk_no LIMIT 1;
    IF FOUND THEN
      UPDATE public.chart_of_accounts a SET account_name = r->>'from'
        FROM jsonb_array_elements(coalesce(v_renames.result->'renamed','[]'::jsonb)) r
        WHERE a.company_id = p_company_id AND a.account_number = r->>'accountNumber' AND a.account_name = r->>'to';
      UPDATE public.chart_of_accounts a SET default_vat_treatment = r->>'fromTreatment',default_vat_rate = (r->>'fromRate')::numeric
        FROM jsonb_array_elements(coalesce(v_renames.result->'vatDefaults','[]'::jsonb)) r
        WHERE a.company_id = p_company_id AND a.account_number = r->>'accountNumber'
          AND a.default_vat_treatment IS NOT DISTINCT FROM r->>'toTreatment'
          AND a.default_vat_rate IS NOT DISTINCT FROM (r->>'toRate')::numeric;
      INSERT INTO public.sie_import_chunks(import_id,company_id,user_id,phase,chunk_no,payload_hash,state,result,completed_at)
        VALUES(p_import_id,p_company_id,v_actor,'undo',100000+v_renames.chunk_no,v_renames.payload_hash,
          'completed',jsonb_build_object('accountNamesRestored',true),clock_timestamp());
      RETURN jsonb_build_object('reversed',0,'done',false);
    END IF;
    UPDATE public.sie_imports SET job_state = 'undone',status = 'replaced',worker_id = NULL,lease_until = NULL,
      error_message = NULL WHERE id = p_import_id;
    UPDATE public.fiscal_periods SET import_hold = NULL WHERE id = v_job.fiscal_period_id AND import_hold = p_import_id;
    RETURN jsonb_build_object('reversed',0,'done',true);
  END IF;
  PERFORM 1 FROM public.journal_entries WHERE id = ANY(v_ids) ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.journal_entries WHERE id = ANY(v_ids) AND
      (source_type NOT IN ('import','opening_balance') OR status <> 'posted')) THEN
    RAISE EXCEPTION 'SIE batch contains a changed or unsupported entry';
  END IF;
  WITH counts AS (
    SELECT voucher_series,count(*)::integer n FROM public.journal_entries WHERE id = ANY(v_ids) GROUP BY voucher_series
  ), reserved AS (
    INSERT INTO public.voucher_sequences(company_id,user_id,fiscal_period_id,voucher_series,last_number)
      SELECT p_company_id,v_actor,v_job.fiscal_period_id,voucher_series,n FROM counts ORDER BY voucher_series
      ON CONFLICT (company_id,fiscal_period_id,voucher_series) DO UPDATE
        SET last_number = voucher_sequences.last_number+EXCLUDED.last_number,updated_at = now()
      RETURNING voucher_series,last_number
  ), originals AS (
    SELECT j.*,r.last_number-c.n+row_number() OVER (PARTITION BY j.voucher_series ORDER BY j.source_ordinal) number
      FROM public.journal_entries j JOIN counts c USING (voucher_series) JOIN reserved r USING (voucher_series)
      WHERE j.id = ANY(v_ids)
  ), headers AS (
    INSERT INTO public.journal_entries(company_id,user_id,fiscal_period_id,voucher_series,voucher_number,entry_date,
      description,source_type,source_id,reverses_id,status)
      SELECT p_company_id,v_actor,v_job.fiscal_period_id,voucher_series,number::integer,entry_date,
        'Makulering: ' || description,'storno',source_id,id,'draft' FROM originals
      RETURNING id,reverses_id,voucher_number,voucher_series
  ), lines AS (
    INSERT INTO public.journal_entry_lines(journal_entry_id,account_number,account_id,debit_amount,credit_amount,
      line_description,currency,amount_in_currency,exchange_rate,tax_code,dimensions,sort_order)
      SELECT h.id,l.account_number,l.account_id,greatest(l.credit_amount-l.debit_amount,0),
        greatest(l.debit_amount-l.credit_amount,0),'Reversal: ' || coalesce(l.line_description,''),l.currency,
        -l.amount_in_currency,l.exchange_rate,l.tax_code,l.dimensions,l.sort_order
      FROM headers h JOIN public.journal_entry_lines l ON l.journal_entry_id = h.reverses_id
      RETURNING journal_entry_id
  )
  SELECT jsonb_agg(jsonb_build_object('id',id,'reverses',reverses_id,'number',voucher_number,'series',voucher_series))
    INTO v_receipt FROM headers;
  -- HOW: 'migration', as write_sie_job_entries stamps the import itself
  -- (20261015235000): imported history taken back out in bulk, never
  -- accepted entry by entry.
  UPDATE public.journal_entries SET status = 'posted',
      commit_method = 'migration',
      committed_actor_type = v_job.undo_actor_type,
      committed_actor_label = CASE WHEN v_job.undo_actor_type IS NULL THEN NULL ELSE v_job.undo_actor_label END
    WHERE id IN (SELECT (r->>'id')::uuid FROM jsonb_array_elements(v_receipt) r);
  UPDATE public.journal_entries j SET status = 'reversed',reversed_by_id = (r->>'id')::uuid
    FROM jsonb_array_elements(v_receipt) r WHERE j.id = (r->>'reverses')::uuid AND j.status = 'posted';

  -- Preserve documents and audit records. Release bank anchors atomically.
  PERFORM 1 FROM public.transactions t WHERE t.company_id = p_company_id AND
    (t.journal_entry_id = ANY(v_ids) OR EXISTS (SELECT 1 FROM public.transaction_voucher_links l
      WHERE l.transaction_id = t.id AND l.company_id = p_company_id AND l.journal_entry_id = ANY(v_ids)))
    ORDER BY t.id FOR UPDATE;
  SELECT array_agg(DISTINCT transaction_id) INTO v_links FROM public.transaction_voucher_links
    WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids);
  DELETE FROM public.transaction_voucher_links WHERE company_id = p_company_id AND transaction_id IN (
    SELECT id FROM public.transactions WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids));
  UPDATE public.transactions SET journal_entry_id = NULL,is_business = NULL,category = NULL,reconciliation_method = NULL
    WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids);
  DELETE FROM public.transaction_voucher_links WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids);
  -- A partly reversed split no longer explains the transaction: release its
  -- remaining bank-line slices, as reverseEntry does for an individual storno.
  DELETE FROM public.transaction_voucher_links WHERE company_id = p_company_id AND transaction_id IN (
    SELECT t.id FROM public.transactions t JOIN public.transaction_voucher_links l ON l.transaction_id = t.id
      AND l.company_id = p_company_id WHERE t.company_id = p_company_id AND t.id = ANY(v_links) AND t.journal_entry_id IS NULL
    GROUP BY t.id,t.amount HAVING bool_and(l.role = 'bank_line') AND abs(round(sum(l.allocated_amount)-t.amount,2)) > 0.005);
  UPDATE public.transactions t SET is_business = NULL,category = NULL,reconciliation_method = NULL
    WHERE t.company_id = p_company_id AND t.id = ANY(v_links) AND t.journal_entry_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.transaction_voucher_links l WHERE l.company_id = p_company_id AND l.transaction_id = t.id);
  -- The invoice register: an invoice or supplier invoice that names one of
  -- the reversed verifikat as its booking or payment voucher is released, as
  -- the bank rows above are, so it reads unbooked and can be booked again
  -- (crm#2010). Not while a replacement import waits behind this undo: it
  -- brings the same verifikat back, and the migration linker moves a link
  -- from the reversed copy to the live one (link-migrated-registration-vouchers).
  v_replaced := EXISTS (SELECT 1 FROM public.sie_imports s WHERE s.supersedes_import_id = p_import_id
    AND s.company_id = p_company_id AND s.job_state NOT IN ('undone','failed'));
  IF NOT v_replaced THEN
    UPDATE public.invoices SET journal_entry_id = NULL
      WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids);
    UPDATE public.supplier_invoices SET registration_journal_entry_id = NULL
      WHERE company_id = p_company_id AND registration_journal_entry_id = ANY(v_ids);
    UPDATE public.supplier_invoices SET payment_journal_entry_id = NULL
      WHERE company_id = p_company_id AND payment_journal_entry_id = ANY(v_ids);
  END IF;
  UPDATE public.fiscal_periods SET opening_balances_set = false
    WHERE company_id = p_company_id AND opening_balance_entry_id = ANY(v_ids);
  UPDATE public.fiscal_periods SET opening_balance_entry_id = NULL
    WHERE company_id = p_company_id AND opening_balance_entry_id = ANY(v_ids);
  INSERT INTO public.sie_import_chunks(import_id,company_id,user_id,phase,chunk_no,payload_hash,state,result,completed_at)
    VALUES(p_import_id,p_company_id,v_actor,'undo',v_first,encode(extensions.digest(v_receipt::text,'sha256'),'hex'),
      'completed',jsonb_build_object('entries',v_receipt),clock_timestamp());
  RETURN jsonb_build_object('reversed',cardinality(v_ids),'done',false);
END;
$$;

-- Rebuilt from 20261016005200_sie_undo_actor.sql (the latest definition).
-- Changed: the batch takes its first voucher whatever its size.
CREATE OR REPLACE FUNCTION public.undo_sie_duplicate_repair_chunk(p_company_id uuid,p_import_id uuid,p_worker_id uuid,p_attempt integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public SET statement_timeout='30s' AS $$
DECLARE v_job public.sie_imports; v_actor uuid; v_ids uuid[]; v_keep_ids uuid[]; v_receipt jsonb;
  v_first integer; v_links uuid[]; v_bad uuid;
BEGIN
  v_job:=public.lock_sie_execution(p_company_id,p_import_id,p_worker_id,p_attempt);
  IF v_job.job_kind<>'duplicate_repair' OR v_job.job_phase<>'undo' THEN RAISE EXCEPTION 'SIE job is not a reviewed repair'; END IF;
  v_actor:=coalesce(v_job.execution_actor_id,v_job.user_id);
  -- WHO: a reviewed repair is staged only by the operator script
  -- (scripts/sie-import/execute-reviewed-repair.ts, service_role), so the
  -- platform posts these stornos: actor 'system', for the stornos below and,
  -- through the GUCs, for every audit row this chunk writes.
  PERFORM set_config('gnubok.actor_type','system',true);
  PERFORM set_config('gnubok.actor_label','SIE duplicate repair',true);
  IF NOT pg_try_advisory_xact_lock(hashtextextended('sie-writer-slot:0',0)) AND
    NOT pg_try_advisory_xact_lock(hashtextextended('sie-writer-slot:1',0)) THEN
    RAISE EXCEPTION 'SIE platform write capacity is busy' USING ERRCODE='55P03';
  END IF;
  WITH candidates AS (
    SELECT i.*,(SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id=i.reverse_entry_id) n
      FROM public.sie_duplicate_repair_items i WHERE i.import_id=p_import_id AND i.reversal_id IS NULL AND i.cancelled_at IS NULL ORDER BY ordinal LIMIT 200
  ), sized AS (SELECT *,sum(n) OVER (ORDER BY ordinal) total FROM candidates)
  SELECT array_agg(reverse_entry_id ORDER BY ordinal),array_agg(keep_entry_id ORDER BY ordinal),min(ordinal)
    INTO v_ids,v_keep_ids,v_first FROM sized WHERE total<=2000 OR total=n;
  IF coalesce(cardinality(v_ids),0)=0 THEN
    IF EXISTS(SELECT 1 FROM public.sie_duplicate_repair_items WHERE import_id=p_import_id AND reversal_id IS NULL AND cancelled_at IS NULL) THEN
      RAISE EXCEPTION 'SIE repair left a listed voucher behind' USING ERRCODE='22023';
    END IF;
    UPDATE public.sie_imports SET job_state='undone',status='replaced',worker_id=NULL,lease_until=NULL,error_message=NULL
      WHERE id=p_import_id;
    UPDATE public.fiscal_periods SET import_hold=NULL WHERE id=v_job.fiscal_period_id AND import_hold=p_import_id;
    RETURN jsonb_build_object('reversed',0,'done',true);
  END IF;
  PERFORM 1 FROM public.journal_entries WHERE id=ANY(v_ids||v_keep_ids) ORDER BY id FOR UPDATE;
  SELECT i.reverse_entry_id INTO v_bad FROM public.sie_duplicate_repair_items i
    JOIN public.journal_entries d ON d.id=i.reverse_entry_id JOIN public.journal_entries k ON k.id=i.keep_entry_id
    WHERE i.import_id=p_import_id AND i.reverse_entry_id=ANY(v_ids) AND (
      d.status<>'posted' OR k.status<>'posted' OR d.company_id<>p_company_id OR k.company_id<>p_company_id
      OR d.fiscal_period_id<>v_job.fiscal_period_id OR k.fiscal_period_id<>v_job.fiscal_period_id
      OR public.sie_repair_content_hash(d.id) IS DISTINCT FROM i.content_hash
      OR public.sie_repair_content_hash(k.id) IS DISTINCT FROM i.content_hash
      OR public.sie_repair_entry_links(d.id) IS DISTINCT FROM i.reverse_links
      OR public.sie_repair_entry_links(k.id) IS DISTINCT FROM i.keep_links) LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'SIE repair review changed for voucher %',v_bad USING ERRCODE='55000'; END IF;
  IF EXISTS(SELECT 1 FROM public.sie_duplicate_repair_items i,
    LATERAL jsonb_array_elements(i.reverse_links) l WHERE i.import_id=p_import_id AND i.reverse_entry_id=ANY(v_ids)
      AND l->>'relationship' NOT IN ('document_attachments.journal_entry_id','document_attachments.journal_entry_line_id',
        'transactions.journal_entry_id','transaction_voucher_links.journal_entry_id','journal_entry_no_doc_required.journal_entry_id')) THEN
    RAISE EXCEPTION 'SIE repair has a dependent record requiring separate review' USING ERRCODE='55000';
  END IF;
  PERFORM set_config('app.sie_repair_job',p_import_id::text,true);
  -- The atomic storno writer below is shared in shape with ordinary batch undo.
  PERFORM 1 FROM public.journal_entries WHERE id = ANY(v_ids) ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.journal_entries WHERE id = ANY(v_ids) AND
      (source_type NOT IN ('import','opening_balance') OR status <> 'posted')) THEN
    RAISE EXCEPTION 'SIE batch contains a changed or unsupported entry';
  END IF;
  WITH counts AS (
    SELECT voucher_series,count(*)::integer n FROM public.journal_entries WHERE id = ANY(v_ids) GROUP BY voucher_series
  ), reserved AS (
    INSERT INTO public.voucher_sequences(company_id,user_id,fiscal_period_id,voucher_series,last_number)
      SELECT p_company_id,v_actor,v_job.fiscal_period_id,voucher_series,n FROM counts ORDER BY voucher_series
      ON CONFLICT (company_id,fiscal_period_id,voucher_series) DO UPDATE
        SET last_number = voucher_sequences.last_number+EXCLUDED.last_number,updated_at = now()
      RETURNING voucher_series,last_number
  ), originals AS (
    SELECT j.*,r.last_number-c.n+row_number() OVER (PARTITION BY j.voucher_series ORDER BY j.voucher_number,j.id) number
      FROM public.journal_entries j JOIN counts c USING (voucher_series) JOIN reserved r USING (voucher_series)
      WHERE j.id = ANY(v_ids)
  ), headers AS (
    INSERT INTO public.journal_entries(company_id,user_id,fiscal_period_id,voucher_series,voucher_number,entry_date,
      description,source_type,source_id,reverses_id,status)
      SELECT p_company_id,v_actor,v_job.fiscal_period_id,voucher_series,number::integer,entry_date,
        'Makulering: ' || description,'storno',source_id,id,'draft' FROM originals
      RETURNING id,reverses_id,voucher_number,voucher_series
  ), lines AS (
    INSERT INTO public.journal_entry_lines(journal_entry_id,account_number,account_id,debit_amount,credit_amount,
      line_description,currency,amount_in_currency,exchange_rate,tax_code,dimensions,sort_order)
      SELECT h.id,l.account_number,l.account_id,greatest(l.credit_amount-l.debit_amount,0),
        greatest(l.debit_amount-l.credit_amount,0),'Reversal: ' || coalesce(l.line_description,''),l.currency,
        -l.amount_in_currency,l.exchange_rate,l.tax_code,l.dimensions,l.sort_order
      FROM headers h JOIN public.journal_entry_lines l ON l.journal_entry_id = h.reverses_id
      RETURNING journal_entry_id
  )
  SELECT jsonb_agg(jsonb_build_object('id',id,'reverses',reverses_id,'number',voucher_number,'series',voucher_series))
    INTO v_receipt FROM headers;
  -- HOW: 'migration', as for the import and its undo: imported history
  -- corrected in bulk, never accepted entry by entry.
  UPDATE public.journal_entries SET status = 'posted',
      commit_method = 'migration',
      committed_actor_type = 'system',
      committed_actor_label = 'SIE duplicate repair'
    WHERE id IN (SELECT (r->>'id')::uuid FROM jsonb_array_elements(v_receipt) r);
  UPDATE public.journal_entries j SET status = 'reversed',reversed_by_id = (r->>'id')::uuid
    FROM jsonb_array_elements(v_receipt) r WHERE j.id = (r->>'reverses')::uuid AND j.status = 'posted';

  -- Preserve documents and audit records. Release bank anchors atomically.
  PERFORM 1 FROM public.transactions t WHERE t.company_id = p_company_id AND
    (t.journal_entry_id = ANY(v_ids) OR EXISTS (SELECT 1 FROM public.transaction_voucher_links l
      WHERE l.transaction_id = t.id AND l.company_id = p_company_id AND l.journal_entry_id = ANY(v_ids)))
    ORDER BY t.id FOR UPDATE;
  SELECT array_agg(DISTINCT transaction_id) INTO v_links FROM public.transaction_voucher_links
    WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids);
  DELETE FROM public.transaction_voucher_links WHERE company_id = p_company_id AND transaction_id IN (
    SELECT id FROM public.transactions WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids));
  UPDATE public.transactions SET journal_entry_id = NULL,is_business = NULL,category = NULL,reconciliation_method = NULL
    WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids);
  DELETE FROM public.transaction_voucher_links WHERE company_id = p_company_id AND journal_entry_id = ANY(v_ids);
  -- A partly reversed split no longer explains the transaction: release its
  -- remaining bank-line slices, as reverseEntry does for an individual storno.
  DELETE FROM public.transaction_voucher_links WHERE company_id = p_company_id AND transaction_id IN (
    SELECT t.id FROM public.transactions t JOIN public.transaction_voucher_links l ON l.transaction_id = t.id
      AND l.company_id = p_company_id WHERE t.company_id = p_company_id AND t.id = ANY(v_links) AND t.journal_entry_id IS NULL
    GROUP BY t.id,t.amount HAVING bool_and(l.role = 'bank_line') AND abs(round(sum(l.allocated_amount)-t.amount,2)) > 0.005);
  UPDATE public.transactions t SET is_business = NULL,category = NULL,reconciliation_method = NULL
    WHERE t.company_id = p_company_id AND t.id = ANY(v_links) AND t.journal_entry_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.transaction_voucher_links l WHERE l.company_id = p_company_id AND l.transaction_id = t.id);
  UPDATE public.fiscal_periods SET opening_balances_set = false
    WHERE company_id = p_company_id AND opening_balance_entry_id = ANY(v_ids);
  UPDATE public.fiscal_periods SET opening_balance_entry_id = NULL
    WHERE company_id = p_company_id AND opening_balance_entry_id = ANY(v_ids);
  UPDATE public.sie_duplicate_repair_items i SET reversal_id=(r->>'id')::uuid
    FROM jsonb_array_elements(v_receipt) r WHERE i.import_id=p_import_id AND i.reverse_entry_id=(r->>'reverses')::uuid;
  INSERT INTO public.sie_import_chunks(import_id,company_id,user_id,phase,chunk_no,payload_hash,state,result,completed_at)
    VALUES(p_import_id,p_company_id,v_actor,'undo',v_first,encode(extensions.digest(v_receipt::text,'sha256'),'hex'),
      'completed',jsonb_build_object('entries',v_receipt,'reviewHash',v_job.manifest->>'reviewHash'),clock_timestamp());
  UPDATE public.sie_imports SET chunks_done=chunks_done+cardinality(v_ids) WHERE id=p_import_id;
  RETURN jsonb_build_object('reversed',cardinality(v_ids),'done',false);
END;
$$;

NOTIFY pgrst, 'reload schema';
