-- sie_replacement_takes_over_invoice_links: a replacement SIE import takes
-- over the invoice links that the undo of the import it replaces kept for it.
--
-- undo_sie_import_chunk (20261119020000) releases what names a verifikat it
-- reverses: bank rows, the opening balance link, and an invoice's or a
-- supplier invoice's booking and payment voucher. For the invoices a
-- replacement (replace_sie_import_job) is the exception: the undo keeps the
-- links, because the replacement brings the same verifikat back and, in
-- that migration's words, the migration linker moves a link from the
-- reversed copy to the live one. Nothing runs that linker when a replacement
-- completes. It runs in a provider migration's link phase only, for the
-- invoices that job lists again, and a year re-imported by hand has no such
-- job at all. So after a re-import an invoice went on naming the reversed
-- first copy of its verifikat while the live copy stood with no invoice: the
-- invoice opened a makulerad verifikat as its booking, the live one showed no
-- invoice, and a later plain undo of the replacement released nothing (the
-- invoice named no verifikat that undo reverses), which left the invoice
-- booked on nothing: the state 20261119020000 was written to end.
--
-- complete_sie_import_job now hands the links over when the completing
-- import replaces another (supersedes_import_id). An invoice's
-- journal_entry_id, and a supplier invoice's registration_journal_entry_id
-- and payment_journal_entry_id, that name a reversed verifikat of the
-- replaced import move to this import's copy of the same verifikat: the same
-- fiscal year and source voucher (series and number, the key that
-- journal_import_source_owned_idx keeps unique among posted imported
-- verifikat), the same date and the same lines (account, debit, credit). A
-- link stays where it was when the new file books that verifikat otherwise or
-- leaves it out, when something already names the new copy, or when a
-- payment row names the reversed verifikat too (the row and the links stay
-- together). Those are left to a person, as before. No journal entry or line
-- is written: only the invoice rows' links move, in the completion's own
-- transaction. An error in the moves leaves every link as it was and the
-- import completes all the same, with a warning in the database log (a
-- cancelled statement still fails the whole completion, which the worker
-- runs again, as before). The import's manifest records the counts
-- (invoiceLinksMoved), or the SQLSTATE of moves that failed. The audit rows
-- of the moves name the actor who asked for the replacement: the one its
-- undo of the previous import recorded (undo_actor_type, 20261016005200).
--
-- Otherwise the function is the body of 20261115190159, unchanged (the
-- newest definition on main, and what production runs).
--
-- pg-test: covered-by tests/pg/sie-undo-releases-invoice-links.pg.test.ts

CREATE OR REPLACE FUNCTION public.complete_sie_import_job(p_company_id uuid, p_import_id uuid,
  p_worker_id uuid, p_attempt integer, p_result jsonb, p_documentation jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_job public.sie_imports; v_opening uuid; v_opening_count integer; v_manifest jsonb;
  v_adjustment_ordinal integer; v_old uuid[]; v_new uuid[]; v_moved jsonb;
  v_invoices integer; v_registrations integer; v_payments integer;
  v_replaced public.sie_imports; v_actor_type text; v_actor_label text;
BEGIN
  v_job := public.lock_sie_execution(p_company_id, p_import_id, p_worker_id, p_attempt);
  IF v_job.job_phase <> 'finalize' OR v_job.chunks_done <> v_job.chunks_total OR EXISTS (
    SELECT 1 FROM public.sie_import_chunks WHERE import_id = p_import_id AND phase IN ('vouchers','finalize') AND state <> 'completed'
  ) THEN RAISE EXCEPTION 'SIE import has unfinished work' USING ERRCODE = '55000'; END IF;
  IF p_result->>'success' IS DISTINCT FROM 'true' OR p_documentation IS NULL OR v_job.file_storage_path IS NULL THEN
    RAISE EXCEPTION 'SIE import archive or result missing' USING ERRCODE = '55000';
  END IF;
  SELECT count(*), (array_agg(id))[1] INTO v_opening_count,v_opening FROM public.journal_entries
    WHERE import_batch_id = p_import_id AND source_type = 'opening_balance' AND status = 'posted';
  IF v_opening_count > 1 THEN RAISE EXCEPTION 'SIE has multiple opening balance entries'; END IF;
  IF v_opening IS NOT NULL THEN
    UPDATE public.fiscal_periods SET opening_balance_entry_id = v_opening,opening_balances_set = true
      WHERE id = v_job.fiscal_period_id AND (opening_balance_entry_id IS NULL OR opening_balance_entry_id = v_opening);
    IF NOT FOUND THEN RAISE EXCEPTION 'SIE opening balance was changed concurrently'; END IF;
  END IF;
  -- A replacement takes over the invoice links its predecessor's undo kept
  -- for it (20261119020000): each moves from the reversed copy to this
  -- import's copy of the same verifikat (see the header). Before the job
  -- reads completed, since the manifest that records it is sealed then.
  IF v_job.supersedes_import_id IS NOT NULL THEN
    -- WHO the audit rows of the moves name: the actor that asked for the
    -- replacement, as the predecessor's undo recorded it, set the way
    -- undo_sie_import_chunk sets it. Put back after the moves.
    SELECT * INTO v_replaced FROM public.sie_imports
      WHERE id = v_job.supersedes_import_id AND company_id = p_company_id;
    v_actor_type := current_setting('gnubok.actor_type', true);
    v_actor_label := current_setting('gnubok.actor_label', true);
    PERFORM set_config('gnubok.actor_type', coalesce(v_replaced.undo_actor_type, ''), true);
    PERFORM set_config('gnubok.actor_label', CASE WHEN v_replaced.undo_actor_type IS NULL THEN ''
      ELSE coalesce(v_replaced.undo_actor_label, '') END, true);
    BEGIN
      SELECT coalesce(array_agg(o.id ORDER BY o.id), '{}'), coalesce(array_agg(n.id ORDER BY o.id), '{}')
        INTO v_old, v_new
        FROM public.journal_entries o
        JOIN public.journal_entries n
          ON n.company_id = p_company_id AND n.import_batch_id = p_import_id
         AND n.source_type = 'import' AND n.status = 'posted'
         AND n.fiscal_period_id = o.fiscal_period_id
         AND n.source_voucher_series = o.source_voucher_series
         AND n.source_voucher_number = o.source_voucher_number
         AND n.entry_date = o.entry_date
        WHERE o.company_id = p_company_id AND o.import_batch_id = v_job.supersedes_import_id
          AND o.source_type = 'import' AND o.status = 'reversed'
          -- Named by an invoice: the only copies with a link to hand over.
          AND (EXISTS (SELECT 1 FROM public.invoices i WHERE i.journal_entry_id = o.id)
            OR EXISTS (SELECT 1 FROM public.supplier_invoices s WHERE s.registration_journal_entry_id = o.id)
            OR EXISTS (SELECT 1 FROM public.supplier_invoices s WHERE s.payment_journal_entry_id = o.id))
          -- A payment row stays on the reversed copy, and the links with it.
          AND NOT EXISTS (SELECT 1 FROM public.invoice_payments p WHERE p.journal_entry_id = o.id)
          AND NOT EXISTS (SELECT 1 FROM public.supplier_invoice_payments p WHERE p.journal_entry_id = o.id)
          -- Nothing names the new copy yet.
          AND NOT EXISTS (SELECT 1 FROM public.invoices i WHERE i.journal_entry_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM public.supplier_invoices s WHERE s.registration_journal_entry_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM public.supplier_invoices s WHERE s.payment_journal_entry_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM public.invoice_payments p WHERE p.journal_entry_id = n.id)
          AND NOT EXISTS (SELECT 1 FROM public.supplier_invoice_payments p WHERE p.journal_entry_id = n.id)
          -- The new file books this verifikat as the old one did.
          AND NOT EXISTS (
            (SELECT l.account_number, l.debit_amount, l.credit_amount
               FROM public.journal_entry_lines l WHERE l.journal_entry_id = o.id
             EXCEPT ALL
             SELECT l.account_number, l.debit_amount, l.credit_amount
               FROM public.journal_entry_lines l WHERE l.journal_entry_id = n.id)
            UNION ALL
            (SELECT l.account_number, l.debit_amount, l.credit_amount
               FROM public.journal_entry_lines l WHERE l.journal_entry_id = n.id
             EXCEPT ALL
             SELECT l.account_number, l.debit_amount, l.credit_amount
               FROM public.journal_entry_lines l WHERE l.journal_entry_id = o.id));
      UPDATE public.invoices i SET journal_entry_id = c.new_id
        FROM unnest(v_old, v_new) AS c(old_id, new_id)
        WHERE i.company_id = p_company_id AND i.journal_entry_id = c.old_id;
      GET DIAGNOSTICS v_invoices = ROW_COUNT;
      UPDATE public.supplier_invoices s SET registration_journal_entry_id = c.new_id
        FROM unnest(v_old, v_new) AS c(old_id, new_id)
        WHERE s.company_id = p_company_id AND s.registration_journal_entry_id = c.old_id;
      GET DIAGNOSTICS v_registrations = ROW_COUNT;
      UPDATE public.supplier_invoices s SET payment_journal_entry_id = c.new_id
        FROM unnest(v_old, v_new) AS c(old_id, new_id)
        WHERE s.company_id = p_company_id AND s.payment_journal_entry_id = c.old_id;
      GET DIAGNOSTICS v_payments = ROW_COUNT;
      v_moved := jsonb_build_object('invoices', v_invoices, 'supplierRegistrations', v_registrations,
        'supplierPayments', v_payments);
    EXCEPTION WHEN OTHERS THEN
      -- The import completes either way, every link where it was. The code
      -- only: a constraint message can carry row data.
      v_moved := jsonb_build_object('error', SQLSTATE);
      RAISE WARNING 'complete_sie_import_job: replacement % kept its invoice links on the replaced import (SQLSTATE %)',
        p_import_id, SQLSTATE;
    END;
    PERFORM set_config('gnubok.actor_type', coalesce(v_actor_type, ''), true);
    PERFORM set_config('gnubok.actor_label', coalesce(v_actor_label, ''), true);
  END IF;
  v_adjustment_ordinal := CASE WHEN v_job.manifest #>> '{finalOrdinals,adjustment}' ~ '^[0-9]{1,9}$'
    THEN (v_job.manifest #>> '{finalOrdinals,adjustment}')::integer ELSE 50001 END;
  SELECT v_job.manifest || jsonb_build_object('chunks',coalesce(jsonb_agg(jsonb_build_object(
      'phase',phase,'number',chunk_no,'hash',payload_hash) ORDER BY phase,chunk_no),'[]'::jsonb),
      'openingBalanceEntryId',v_opening,'adjustmentEntryId',(SELECT id FROM public.journal_entries
        WHERE import_batch_id = p_import_id AND source_ordinal = v_adjustment_ordinal))
      || CASE WHEN v_moved IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('invoiceLinksMoved',v_moved) END
    INTO v_manifest
    FROM public.sie_import_chunks WHERE import_id = p_import_id AND phase IN ('vouchers','finalize');
  UPDATE public.sie_imports SET job_state = 'completed', status = 'completed',
    manifest = v_manifest,opening_balance_entry_id = v_opening,
    job_result = p_result, migration_documentation = p_documentation, imported_at = clock_timestamp(),
    worker_id = NULL, lease_until = NULL, error_message = NULL
    WHERE id = p_import_id;
  UPDATE public.fiscal_periods SET import_hold = NULL WHERE id = v_job.fiscal_period_id AND import_hold = p_import_id;
  UPDATE public.sie_import_chunks SET payload = NULL WHERE import_id = p_import_id AND
    (phase IN ('vouchers','finalize') OR (phase = 'prepare' AND chunk_no > 100000 AND chunk_no < 200000));
END;
$$;
-- Same grants as 20260911140523 (CREATE OR REPLACE keeps them; restated).
REVOKE ALL ON FUNCTION public.complete_sie_import_job(uuid,uuid,uuid,integer,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.complete_sie_import_job(uuid,uuid,uuid,integer,jsonb,jsonb) TO service_role;
