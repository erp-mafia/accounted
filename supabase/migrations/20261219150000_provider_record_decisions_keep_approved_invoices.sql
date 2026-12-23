-- pg-test: tests/pg/provider-migration-record-decision.pg.test.ts
-- decide_provider_migration_record keeps approved, attested, accrued and payment-batched supplier
-- invoices as confirm_migration_invoice_vat does. Databases that already ran
-- 20261120233000 get the guard from here.
-- It also keeps what is settled or issued: a supplier invoice whose status is no longer open
-- (paid, partially paid, credited, reversed, disputed) or that a kontantmetod cut-off carries, and
-- a sales invoice that is no longer a draft or that was delivered (e-mail, Peppol), drawn by
-- autogiro, sent to collection, written off or carried by a cut-off. Such a row takes only notes,
-- payment reference and due date from the source; anything else needs a credit note here.
CREATE OR REPLACE FUNCTION public.decide_provider_migration_record(
  p_job_id uuid,p_record_id uuid,p_company_id uuid,p_user_id uuid,p_action text,
  p_values jsonb DEFAULT '{}'::jsonb,p_items jsonb DEFAULT NULL,p_expected_updated_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE j public.migration_jobs; c public.migration_job_chunks; tbl text; old_row jsonb;
  allowed text[]; assignments text; protected boolean; item jsonb; child_table text; parent_key text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM company_members WHERE company_id=p_company_id AND user_id=p_user_id
    AND role IN ('owner','admin','member')) THEN RAISE EXCEPTION 'MIGRATION_WRITE_FORBIDDEN'; END IF;
  IF p_action IS NULL OR p_action NOT IN ('source','ignore') THEN RAISE EXCEPTION 'MIGRATION_REVIEW_INVALID'; END IF;
  SELECT * INTO STRICT j FROM migration_jobs WHERE id=p_job_id AND company_id=p_company_id FOR UPDATE;
  IF j.state NOT IN ('completed','needs_attention') OR j.phase<>'completed' THEN RAISE EXCEPTION 'MIGRATION_REVIEW_BUSY'; END IF;
  SELECT * INTO STRICT c FROM migration_job_chunks WHERE id=p_record_id AND job_id=j.id AND company_id=p_company_id FOR UPDATE;
  IF c.state<>'needs_attention' THEN
    IF c.receipt->'reviewDecision'->>'action'=p_action THEN RETURN jsonb_build_object('queued',false); END IF;
    RAISE EXCEPTION 'MIGRATION_REVIEW_STALE';
  END IF;
  IF p_action='source' AND c.error_code IS DISTINCT FROM 'MIGRATION_SOURCE_CHANGED' THEN
    -- Only this record re-enters its failed phase. Other outstanding records stay stopped.
    UPDATE migration_job_chunks SET state=CASE error_phase WHEN 'link' THEN 'imported'
      WHEN 'reconcile' THEN 'linked' WHEN 'settle' THEN 'planned' ELSE 'pending' END,
      receipt=receipt||jsonb_build_object('previous_error_code',error_code,'reviewDecision',
        jsonb_build_object('action','source','by',p_user_id,'at',clock_timestamp())),error_code=NULL,error_phase=NULL WHERE id=c.id;
    UPDATE migration_jobs SET user_id=p_user_id,state='queued',phase=COALESCE(c.error_phase,'import'),
      worker_id=NULL,lease_until=NULL,next_attempt_at=NULL,failures=0,error_code=NULL WHERE id=j.id;
    RETURN jsonb_build_object('queued',true);
  END IF;
  IF p_action='source' THEN
    IF c.target_id IS NULL OR p_values IS NULL OR jsonb_typeof(p_values)<>'object'
      OR (p_items IS NOT NULL AND jsonb_typeof(p_items)<>'array') THEN RAISE EXCEPTION 'MIGRATION_REVIEW_INVALID'; END IF;
    tbl:=CASE c.resource WHEN 'salesInvoices' THEN 'invoices' WHEN 'supplierInvoices' THEN 'supplier_invoices'
      WHEN 'customers' THEN 'customers' WHEN 'suppliers' THEN 'suppliers' END;
    IF tbl IS NULL THEN RAISE EXCEPTION 'MIGRATION_REVIEW_INVALID'; END IF;
    EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE id=$1 AND company_id=$2 FOR UPDATE',tbl)
      INTO old_row USING c.target_id,p_company_id;
    IF old_row IS NULL OR p_expected_updated_at IS NULL
      OR (old_row->>'updated_at')::timestamptz IS DISTINCT FROM p_expected_updated_at THEN
      RAISE EXCEPTION 'MIGRATION_REVIEW_STALE'; END IF;
    IF c.resource IN ('salesInvoices','supplierInvoices') THEN
      allowed:=ARRAY['invoice_number','supplier_invoice_number','invoice_date','due_date','delivery_date','status',
        'currency','subtotal','vat_amount','total','subtotal_sek','vat_amount_sek','total_sek','exchange_rate','vat_rate','vat_treatment','reverse_charge','paid_amount','remaining_amount','paid_at','payment_reference','notes','is_credit_note'];
      protected:=old_row->>'journal_entry_id' IS NOT NULL OR old_row->>'registration_journal_entry_id' IS NOT NULL
        OR old_row->>'payment_journal_entry_id' IS NOT NULL;
      IF c.resource='supplierInvoices' THEN
        -- Approval, attestation, accrual and payment-batch state is protected as in confirm_migration_invoice_vat.
        protected:=protected OR old_row->>'approved_at' IS NOT NULL
          OR EXISTS(SELECT 1 FROM supplier_invoice_payments WHERE supplier_invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM supplier_invoice_attestations WHERE supplier_invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM accrual_schedules WHERE supplier_invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM supplier_payment_batch_items WHERE supplier_invoice_id=c.target_id)
          -- Settled, credited or disputed: only an open invoice follows the source.
          OR COALESCE(old_row->>'status','') NOT IN ('registered','approved','overdue')
          OR EXISTS(SELECT 1 FROM kontantmetod_cutoff_entries WHERE supplier_invoice_id=c.target_id);
      ELSE
        -- An issued invoice is a document the customer has: only a draft follows the source.
        protected:=protected OR COALESCE(old_row->>'status','draft')<>'draft'
          OR EXISTS(SELECT 1 FROM invoice_payments WHERE invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM invoice_deliveries WHERE invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM peppol_deliveries WHERE invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM autogiro_debits WHERE invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM collection_cases WHERE invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM invoice_write_offs WHERE invoice_id=c.target_id)
          OR EXISTS(SELECT 1 FROM kontantmetod_cutoff_entries WHERE invoice_id=c.target_id);
      END IF;
      IF protected AND (p_items IS NOT NULL OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_values) k
        WHERE k NOT IN ('notes','payment_reference','due_date'))) THEN
        RAISE EXCEPTION 'MIGRATION_REVIEW_BOOKED_CONFLICT'; END IF;
    ELSE
      allowed:=ARRAY['name','email','phone','address_line1','address_line2','postal_code','city','country','org_number',
        'vat_number','bankgiro','plusgiro','bank_account','default_payment_terms','notes'];
      IF p_items IS NOT NULL THEN RAISE EXCEPTION 'MIGRATION_REVIEW_INVALID'; END IF;
    END IF;
    IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_values) k WHERE NOT(k=ANY(allowed))) THEN
      RAISE EXCEPTION 'MIGRATION_REVIEW_INVALID'; END IF;
    SELECT string_agg(format('%1$I=(jsonb_populate_record(NULL::public.%2$I,$1)).%1$I',k,tbl),',')
      INTO assignments FROM jsonb_object_keys(p_values) k;
    IF assignments IS NOT NULL THEN
      EXECUTE format('UPDATE public.%I SET %s WHERE id=$2 AND company_id=$3',tbl,assignments)
        USING p_values,c.target_id,p_company_id;
    END IF;
    IF p_items IS NOT NULL THEN
      IF jsonb_array_length(p_items)>1000 THEN RAISE EXCEPTION 'MIGRATION_REVIEW_INVALID'; END IF;
      child_table:=CASE c.resource WHEN 'salesInvoices' THEN 'invoice_items' ELSE 'supplier_invoice_items' END;
      parent_key:=CASE c.resource WHEN 'salesInvoices' THEN 'invoice_id' ELSE 'supplier_invoice_id' END;
      EXECUTE format('DELETE FROM public.%I WHERE %I=$1',child_table,parent_key) USING c.target_id;
      FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
        PERFORM insert_provider_migration_row(child_table,(item-'id'-'invoice_id'-'supplier_invoice_id')||jsonb_build_object(parent_key,c.target_id));
      END LOOP;
    END IF;
  END IF;
  -- Acknowledge exactly this source version, including an explicit decision to keep the local values.
  UPDATE migration_source_records SET source_hash=c.source_hash WHERE company_id=p_company_id AND provider=j.provider
    AND account_key=j.account_key AND resource=c.resource AND source_id=c.source_id AND target_id=c.target_id;
  UPDATE migration_job_chunks SET state=CASE p_action WHEN 'ignore' THEN 'skipped' ELSE 'done' END,
    error_code=NULL,error_phase=NULL,receipt=receipt||jsonb_build_object('reason',CASE p_action WHEN 'ignore' THEN 'ignored' ELSE 'source_applied' END,
      'reviewDecision',jsonb_build_object('action',p_action,'by',p_user_id,'at',clock_timestamp(),'sourceHash',c.source_hash)) WHERE id=c.id;
  IF j.phase='completed' AND NOT EXISTS(SELECT 1 FROM migration_job_chunks WHERE job_id=j.id
    AND state IN ('needs_attention','pending','imported','linked','planned')) THEN
    UPDATE migration_jobs SET state='completed',review_accepted_at=clock_timestamp(),review_deferred_at=NULL,error_code=NULL WHERE id=j.id;
  END IF;
  RETURN jsonb_build_object('queued',false);
END $$;
REVOKE ALL ON FUNCTION public.decide_provider_migration_record(uuid,uuid,uuid,uuid,text,jsonb,jsonb,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.decide_provider_migration_record(uuid,uuid,uuid,uuid,text,jsonb,jsonb,timestamptz) TO service_role;
