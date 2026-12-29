-- An invoice that another system issued asks for the exact total its document
-- states, also when it was stored here as a draft first.
--
-- The importer writes ore_rounding false on every issued invoice it inserts
-- (entity-mapper.ts mapSalesInvoice). Two statements issue a row that is here
-- already: a draft of an earlier import that the provider reports issued
-- (commit_provider_migration_records), and a draft whose verifikat the source's
-- books hold (commit_provider_migration_followup). Neither wrote the choice, so
-- invoices_freeze_ore_rounding froze the company's setting on the row, and an
-- invoice of 687,50 kr asked for 688 kr here, which nobody had asked the
-- customer for. The first now takes the choice of the row it is given (a row
-- without one, from the worker of the version before, leaves it as it was), the
-- second writes false, and so does the linker in TypeScript
-- (link-migrated-registration-vouchers.ts).
--
-- Nothing else changes. The bodies are copied verbatim, the first from
-- 20261220191500 and the second from 20261101045830, each with that column and
-- its comment added; signatures, SECURITY INVOKER and search_path are the same,
-- and privileges are kept by CREATE OR REPLACE. No stored invoice is changed.
--
-- pg-test: tests/pg/provider-migration-draft-issued-since.pg.test.ts
-- pg-test: tests/pg/invoice-draft-has-no-verifikat.pg.test.ts

CREATE OR REPLACE FUNCTION public.commit_provider_migration_records(p_job_id uuid,p_worker_id uuid,p_attempt integer,p_records jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE j public.migration_jobs; c public.migration_job_chunks; r jsonb; row_data jsonb; item jsonb;
  target uuid; party uuid; tbl text; ids uuid[]; row_result jsonb; was_new boolean; message text;
  legacy public.invoices; reused boolean; fortnox text; settled boolean; issued boolean; kept boolean;
  own boolean; theirs boolean; clash text;
BEGIN
  j:=lock_provider_migration_job(p_job_id,p_worker_id,p_attempt);
  IF j.phase<>'import' OR jsonb_array_length(p_records)>25 THEN RAISE EXCEPTION 'MIGRATION_PHASE_CONFLICT'; END IF;
  FOR r IN SELECT value FROM jsonb_array_elements(p_records) LOOP
    SELECT * INTO STRICT c FROM migration_job_chunks WHERE id=(r->>'id')::uuid AND job_id=j.id FOR UPDATE;
    IF c.state<>'pending' THEN CONTINUE; END IF;
    BEGIN
      IF r ? 'skip' THEN
        UPDATE migration_job_chunks SET state='skipped',receipt=jsonb_build_object('reason',r->>'skip') WHERE id=c.id;
        CONTINUE;
      END IF;
      IF r ? 'error' THEN RAISE EXCEPTION '%',r->>'error'; END IF;
      IF c.resource IN ('customers','suppliers') THEN
        target:=resolve_provider_migration_party(j.id,c.resource,c.source_id,r->'row');
        UPDATE migration_job_chunks SET state='done',target_id=target,receipt='{"imported":true}' WHERE id=c.id;
        CONTINUE;
      END IF;
      tbl:=CASE c.resource WHEN 'salesInvoices' THEN 'invoices' ELSE 'supplier_invoices' END;
      SELECT target_id INTO target FROM migration_source_records WHERE company_id=j.company_id AND provider=j.provider
        AND account_key=j.account_key AND resource=c.resource AND source_id=c.source_id;
      was_new:=false;
      reused:=false;
      party:=NULL;
      -- A sales invoice number is unique per company: it is the record's own
      -- identity. Adopt on it, never on the customer the job derived for it.
      IF target IS NULL AND c.resource='salesInvoices' AND NULLIF(r->'row'->>'invoice_number','') IS NOT NULL THEN
        SELECT * INTO legacy FROM invoices WHERE company_id=j.company_id AND invoice_number=r->'row'->>'invoice_number'
          FOR UPDATE;
        IF FOUND THEN
          IF legacy.invoice_date IS DISTINCT FROM (r->'row'->>'invoice_date')::date
            OR legacy.currency IS DISTINCT FROM r->'row'->>'currency'
            OR legacy.total IS DISTINCT FROM (r->'row'->>'total')::numeric THEN
            RAISE EXCEPTION 'MIGRATION_INVOICE_NUMBER_TAKEN';
          END IF;
          IF EXISTS(SELECT 1 FROM migration_source_records WHERE company_id=j.company_id AND provider=j.provider
            AND account_key=j.account_key AND resource=c.resource AND target_id=legacy.id AND source_id<>c.source_id) THEN
            RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
          IF legacy.customer_id IS NOT NULL THEN
            party:=adopt_provider_migration_invoice_party(j.id,r->>'party_source_id',legacy.customer_id);
          END IF;
          target:=legacy.id;
          INSERT INTO migration_source_records(company_id,user_id,provider,account_key,resource,source_id,target_id)
            VALUES(j.company_id,j.user_id,j.provider,j.account_key,c.resource,c.source_id,target);
        END IF;
      END IF;
      IF party IS NULL THEN
        party:=resolve_provider_migration_party(j.id,
          CASE c.resource WHEN 'salesInvoices' THEN 'customers' ELSE 'suppliers' END,r->>'party_source_id',r->'party');
      END IF;
      row_data:=r->'row'||jsonb_build_object('company_id',j.company_id,'user_id',j.user_id,
        CASE c.resource WHEN 'salesInvoices' THEN 'customer_id' ELSE 'supplier_id' END,party);
      -- Fortnox numbers its supplier invoices itself (löpnummer, the chunk's
      -- source id), apart from the number the supplier printed. The row keeps
      -- it in fortnox_number, and a Fortnox record is recognised by it before
      -- anything else (crm#1157).
      fortnox:=CASE WHEN j.provider='fortnox' AND c.resource='supplierInvoices'
        AND NULLIF(btrim(c.source_id),'') IS NOT NULL AND c.source_id NOT LIKE 'missing:%' THEN btrim(c.source_id) END;
      IF fortnox IS NOT NULL THEN
        row_data:=row_data||jsonb_build_object('fortnox_number',fortnox);
        IF target IS NULL THEN
          SELECT id INTO target FROM supplier_invoices WHERE company_id=j.company_id AND fortnox_number=fortnox;
        END IF;
        -- An import from before fortnox_number holds the löpnummer as its
        -- supplier number: the same supplier, number and header is that
        -- invoice. The same supplier and number on another header is refused,
        -- never guessed at: it may be that invoice edited here, or another one.
        IF target IS NULL THEN
          SELECT array_agg(id) INTO ids FROM (SELECT id FROM supplier_invoices WHERE company_id=j.company_id
            AND supplier_id=party AND fortnox_number IS NULL AND supplier_invoice_number=fortnox LIMIT 2) earlier;
          IF cardinality(ids)>1 THEN RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
          IF ids[1] IS NOT NULL THEN
            IF NOT EXISTS(SELECT 1 FROM supplier_invoices WHERE id=ids[1]
              AND invoice_date=(row_data->>'invoice_date')::date AND currency=row_data->>'currency'
              AND total=(row_data->>'total')::numeric
              AND is_credit_note=COALESCE((row_data->>'is_credit_note')::boolean,false)) THEN
              RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS';
            END IF;
            target:=ids[1];
          END IF;
        END IF;
        IF target IS NOT NULL AND NOT EXISTS(SELECT 1 FROM migration_source_records WHERE company_id=j.company_id
          AND provider=j.provider AND account_key=j.account_key AND resource=c.resource AND source_id=c.source_id) THEN
          IF EXISTS(SELECT 1 FROM migration_source_records WHERE company_id=j.company_id AND provider=j.provider
            AND account_key=j.account_key AND resource=c.resource AND target_id=target AND source_id<>c.source_id) THEN
            RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
          INSERT INTO migration_source_records(company_id,user_id,provider,account_key,resource,source_id,target_id)
            VALUES(j.company_id,j.user_id,j.provider,j.account_key,c.resource,c.source_id,target);
        END IF;
      END IF;
      IF target IS NULL THEN
        -- Supplier invoice numbers are unique per supplier only: adopt on
        -- supplier AND number AND date/currency/total/kind. Number-less records
        -- are identified exclusively by their source map.
        EXECUTE format('SELECT array_agg(id) FROM (SELECT id FROM public.%I WHERE company_id=$1
          AND %I=$2->>%L AND %I=($2->>%L)::uuid AND invoice_date=($2->>''invoice_date'')::date
          AND currency=$2->>''currency'' AND total=($2->>''total'')::numeric %s LIMIT 2) matches',
          tbl,CASE c.resource WHEN 'salesInvoices' THEN 'invoice_number' ELSE 'supplier_invoice_number' END,
          CASE c.resource WHEN 'salesInvoices' THEN 'invoice_number' ELSE 'supplier_invoice_number' END,
          CASE c.resource WHEN 'salesInvoices' THEN 'customer_id' ELSE 'supplier_id' END,
          CASE c.resource WHEN 'salesInvoices' THEN 'customer_id' ELSE 'supplier_id' END,
          CASE WHEN c.resource='supplierInvoices' THEN 'AND is_credit_note=COALESCE(($2->>''is_credit_note'')::boolean,false)' ELSE '' END)
          INTO ids USING j.company_id,row_data;
        IF cardinality(ids)>1 THEN RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
        target:=ids[1];
        -- An invoice stored by the reused-number rule below has no number and
        -- the source number as payment_reference: the same header is the same
        -- invoice on a run that has lost its source map.
        IF target IS NULL AND c.resource='supplierInvoices'
          AND NULLIF(row_data->>'supplier_invoice_number','') IS NOT NULL THEN
          SELECT array_agg(id) INTO ids FROM (SELECT id FROM supplier_invoices WHERE company_id=j.company_id
            AND supplier_id=party AND supplier_invoice_number IS NULL
            AND payment_reference=row_data->>'supplier_invoice_number'
            AND invoice_date=(row_data->>'invoice_date')::date AND currency=row_data->>'currency'
            AND total=(row_data->>'total')::numeric
            AND is_credit_note=COALESCE((row_data->>'is_credit_note')::boolean,false) LIMIT 2) moved;
          IF cardinality(ids)>1 THEN RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
          target:=ids[1];
        END IF;
        -- No invoice on the resolved card is this Fortnox record. An import
        -- from before fortnox_number may hold it on another card: that import
        -- put an invoice on the card with the org number the invoice gives,
        -- else on the card with the name it gives (one it made when none had
        -- it), never by Fortnox's supplier number, and it kept the löpnummer
        -- as the supplier number. The löpnummer is the company's own series at
        -- Fortnox, and only the same header makes an invoice holding it this
        -- record, as repair_fortnox_supplier_invoice_numbers reads it. Such an
        -- invoice is adopted only when no verifikat and no payment is tied to
        -- it (that import booked none; one registered here is booked when it
        -- is registered, or when it is paid) and it sits on a card that names
        -- the record's supplier: its org number (the one the invoice gives,
        -- else the one the resolved card has from Fortnox's register), or the
        -- name the invoice gives with no other org number. Any other may be
        -- another invoice, and two cannot be told apart: both are refused for
        -- a person, never guessed at and never stored twice.
        IF target IS NULL AND fortnox IS NOT NULL THEN
          SELECT array_agg(id) INTO ids FROM (SELECT id FROM supplier_invoices WHERE company_id=j.company_id
            AND fortnox_number IS NULL AND supplier_invoice_number=fortnox
            AND invoice_date=(row_data->>'invoice_date')::date AND currency=row_data->>'currency'
            AND total=(row_data->>'total')::numeric
            AND is_credit_note=COALESCE((row_data->>'is_credit_note')::boolean,false) LIMIT 2 FOR UPDATE) elsewhere;
          IF cardinality(ids)>1 THEN RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
          IF ids[1] IS NOT NULL AND NOT EXISTS(SELECT 1 FROM supplier_invoices si JOIN suppliers s ON s.id=si.supplier_id
            CROSS JOIN LATERAL (SELECT COALESCE(public.party_org_key(r->'party'->>'org_number'),
              (SELECT public.party_org_key(p.org_number) FROM suppliers p WHERE p.id=party)) AS org_key) named
            WHERE si.id=ids[1] AND si.registration_journal_entry_id IS NULL AND si.payment_journal_entry_id IS NULL
              AND NOT EXISTS(SELECT 1 FROM supplier_invoice_payments pay WHERE pay.supplier_invoice_id=si.id)
              AND (public.party_org_key(s.org_number)=named.org_key
                OR (NULLIF(lower(btrim(regexp_replace(s.name,'\s+',' ','g'))),'')=lower(btrim(regexp_replace(r->'party'->>'name','\s+',' ','g')))
                  AND (public.party_org_key(s.org_number) IS NULL OR named.org_key IS NULL)))) THEN
            RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS';
          END IF;
          target:=ids[1];
        END IF;
        IF target IS NOT NULL AND EXISTS(SELECT 1 FROM migration_source_records
          WHERE company_id=j.company_id AND provider=j.provider AND account_key=j.account_key
            AND resource=c.resource AND target_id=target AND source_id<>c.source_id) THEN
          RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
        IF target IS NULL THEN
          IF c.resource='supplierInvoices' THEN
            -- Mirror idx_supplier_invoices_company_supplier_number: a live
            -- same-supplier number that did not match is a named conflict.
            IF NULLIF(row_data->>'supplier_invoice_number','') IS NOT NULL
              AND COALESCE(row_data->>'status','') NOT IN ('credited','reversed')
              AND EXISTS(SELECT 1 FROM supplier_invoices WHERE company_id=j.company_id AND supplier_id=party
                AND supplier_invoice_number=row_data->>'supplier_invoice_number'
                AND status NOT IN ('credited','reversed')) THEN
              -- A number the supplier puts on every invoice (an autogiro or
              -- contract reference, crm#1039): another invoice date makes it
              -- another invoice. It is stored without a number, the reference
              -- kept as its payment_reference. The same number and date (also
              -- against an invoice stored this way), or another payment
              -- reference already on the record, stays a refusal.
              IF EXISTS(SELECT 1 FROM supplier_invoices WHERE company_id=j.company_id AND supplier_id=party
                  AND status NOT IN ('credited','reversed') AND invoice_date=(row_data->>'invoice_date')::date
                  AND (supplier_invoice_number=row_data->>'supplier_invoice_number'
                    OR (supplier_invoice_number IS NULL AND payment_reference=row_data->>'supplier_invoice_number')))
                OR (NULLIF(row_data->>'payment_reference','') IS NOT NULL
                  AND row_data->>'payment_reference'<>row_data->>'supplier_invoice_number') THEN
                RAISE EXCEPTION 'MIGRATION_INVOICE_NUMBER_TAKEN';
              END IF;
              row_data:=row_data||jsonb_build_object('supplier_invoice_number',NULL,
                'payment_reference',row_data->>'supplier_invoice_number');
              reused:=true;
            END IF;
            row_data:=row_data||jsonb_build_object('arrival_number',get_next_arrival_number(j.company_id));
          END IF;
          target:=insert_provider_migration_row(tbl,row_data);
          was_new:=true;
        END IF;
        INSERT INTO migration_source_records(company_id,user_id,provider,account_key,resource,source_id,target_id)
          VALUES(j.company_id,j.user_id,j.provider,j.account_key,c.resource,c.source_id,target);
      END IF;
      -- A stored invoice taken for a Fortnox record carries its löpnummer from
      -- now on; one that carries another löpnummer is not this record.
      IF fortnox IS NOT NULL AND NOT was_new THEN
        IF EXISTS(SELECT 1 FROM supplier_invoices WHERE id=target AND fortnox_number<>fortnox) THEN
          RAISE EXCEPTION 'MIGRATION_INVOICE_AMBIGUOUS'; END IF;
        UPDATE supplier_invoices SET fortnox_number=fortnox
          WHERE id=target AND company_id=j.company_id AND fortnox_number IS NULL;
      END IF;
      -- Never fill a native/adopted document with rows for a different amount.
      EXECUTE format('SELECT array_agg(id) FROM public.%I WHERE id=$1 AND company_id=$2
        AND total=($3->>''total'')::numeric AND currency=$3->>''currency''',tbl) INTO ids USING target,j.company_id,row_data;
      IF ids IS NULL THEN RAISE EXCEPTION 'MIGRATION_INVOICE_CHANGED'; END IF;
      IF jsonb_array_length(r->'items')>0 THEN
        IF c.resource='salesInvoices' THEN
          row_result:=complete_invoice_rows(j.company_id,target,r->'items',
            CASE WHEN COALESCE((r->'warnings'->>'vatUnresolved')::boolean,false) THEN NULL ELSE
              jsonb_build_object('subtotal',row_data->'subtotal','subtotal_sek',row_data->'subtotal_sek',
                'vat_amount',row_data->'vat_amount','vat_amount_sek',row_data->'vat_amount_sek',
                'vat_rate',row_data->'vat_rate','vat_treatment',row_data->'vat_treatment') END);
          IF NOT COALESCE((row_result->>'ok')::boolean,false) THEN RAISE EXCEPTION '%',row_result->>'code'; END IF;
          IF (row_result->>'wrote')::boolean THEN
            INSERT INTO processing_history(company_id,correlation_id,aggregate_type,aggregate_id,event_type,payload,actor,occurred_at)
            VALUES(j.company_id,j.id,'Invoice',target,'InvoiceRowsCompleted',
              jsonb_build_object('source','provider-migration-worker','provider',j.provider,'consent_id',j.consent_id,
                'rows',jsonb_array_length(r->'items'),'header_updated',row_result->'header_updated'),
              jsonb_build_object('type','user','id',j.user_id),clock_timestamp());
          END IF;
        ELSE
          PERFORM 1 FROM supplier_invoices WHERE id=target AND company_id=j.company_id FOR UPDATE;
          IF NOT EXISTS(SELECT 1 FROM supplier_invoice_items WHERE supplier_invoice_id=target) THEN
            IF was_new AND NOT COALESCE((r->'warnings'->>'vatUnresolved')::boolean,false) THEN
              UPDATE supplier_invoices SET subtotal=(row_data->>'subtotal')::numeric,
                subtotal_sek=(row_data->>'subtotal_sek')::numeric,vat_amount=(row_data->>'vat_amount')::numeric,
                vat_amount_sek=(row_data->>'vat_amount_sek')::numeric,vat_treatment=row_data->>'vat_treatment'
                WHERE id=target AND company_id=j.company_id;
            END IF;
            FOR item IN SELECT value FROM jsonb_array_elements(r->'items') LOOP
              PERFORM insert_provider_migration_row('supplier_invoice_items',item||jsonb_build_object('supplier_invoice_id',target));
            END LOOP;
          END IF;
        END IF;
      END IF;
      -- A bank match or an edit saved at the same moment is waited for, so that
      -- the two updates below see it. own: a receipt of this very provider
      -- record says the import wrote the invoice or its payment state. theirs:
      -- the provider's customer is the one on the invoice. The mapping alone
      -- does not say so, because an invoice adopted on its number (above, or by
      -- an earlier job) lends the record its own customer: without a record of
      -- its own the two state the same org number, or the same name where one
      -- of them states none.
      own:=false;
      theirs:=false;
      IF c.resource='salesInvoices' AND NOT was_new THEN
        PERFORM 1 FROM invoices WHERE id=target AND company_id=j.company_id FOR UPDATE;
        own:=EXISTS(SELECT 1 FROM migration_job_chunks p JOIN migration_jobs pj ON pj.id=p.job_id
          WHERE p.company_id=j.company_id AND pj.provider=j.provider AND pj.account_key=j.account_key
            AND p.resource=c.resource AND p.source_id=c.source_id AND p.target_id=target
            AND (p.receipt->>'imported'='true' OR p.receipt->>'paymentStateFromProvider'='true'
              OR p.receipt->>'issuedAtProvider'='true'));
        theirs:=EXISTS(SELECT 1 FROM migration_source_records m JOIN customers k ON k.id=m.target_id
          CROSS JOIN LATERAL (SELECT public.party_org_key(k.org_number) AS here,
            public.party_org_key(r->'party'->>'org_number') AS there) org
          WHERE m.company_id=j.company_id AND m.provider=j.provider AND m.account_key=j.account_key
            AND m.resource='customers' AND m.source_id=r->>'party_source_id' AND m.target_id=party
            AND (org.here=org.there OR ((org.here IS NULL OR org.there IS NULL)
              AND (own OR NULLIF(lower(btrim(regexp_replace(k.name,'\s+',' ','g'))),'')
                =lower(btrim(regexp_replace(r->'party'->>'name','\s+',' ','g')))))));
      END IF;
      -- A sales invoice stored before keeps its header, not a payment state
      -- the provider has moved past since. One the provider now reports paid
      -- or part paid takes the payment columns the import writes for a new
      -- row (resolveInvoiceSettlement), when nothing about its payment was
      -- decided here: still sent or overdue with nothing paid, or part paid with
      -- less than the provider now reports, when that part payment is this
      -- record's own, the customer is the provider's and no bank row is matched
      -- to it (a match raises paid_amount a moment before its payment row is
      -- there); no payment row, not a credit note and none credits it, no
      -- deduction, no write-off, no collection case, no live autogiro debit, no
      -- kontantmetod year-end carry. No verifikat is written or linked and no
      -- payment row is made, as for an invoice the import first sees settled.
      settled:=false;
      IF c.resource='salesInvoices' AND NOT was_new AND row_data->>'status' IN ('paid','partially_paid')
        AND (row_data->>'paid_amount')::numeric>0 THEN
        UPDATE invoices SET status=row_data->>'status',paid_amount=(row_data->>'paid_amount')::numeric,
          remaining_amount=(row_data->>'remaining_amount')::numeric,
          paid_at=NULLIF(row_data->>'paid_at','')::timestamptz
          WHERE id=target AND company_id=j.company_id
            AND ((status IN ('sent','overdue') AND COALESCE(paid_amount,0)=0)
              OR (status='partially_paid' AND paid_amount<(row_data->>'paid_amount')::numeric
                AND own AND theirs AND customer_id=party
                AND NOT EXISTS(SELECT 1 FROM transactions t WHERE t.company_id=j.company_id AND t.invoice_id=target)))
            AND deduction_total=0 AND credited_invoice_id IS NULL AND total>0
            AND NOT EXISTS(SELECT 1 FROM invoice_payments WHERE invoice_id=target)
            AND NOT EXISTS(SELECT 1 FROM invoices cn WHERE cn.credited_invoice_id=target)
            AND NOT EXISTS(SELECT 1 FROM invoice_write_offs w WHERE w.invoice_id=target)
            AND NOT EXISTS(SELECT 1 FROM collection_cases cc WHERE cc.invoice_id=target)
            AND NOT EXISTS(SELECT 1 FROM autogiro_debits ad WHERE ad.invoice_id=target AND ad.status IN ('sent','debited'))
            AND NOT EXISTS(SELECT 1 FROM kontantmetod_cutoff_entries k
              WHERE k.company_id=j.company_id AND k.invoice_id=target);
        settled:=FOUND;
      END IF;
      -- Nor does it stay a draft when the provider says it went out: it was sent
      -- there since, or an earlier reading of the provider took it for unsent.
      -- It takes the status and the payment columns the import writes for a new
      -- row. Only a draft that still is the provider's invoice: the same number,
      -- dates, total, VAT (when the provider's can be read), currency and
      -- customer (theirs), with no deduction and no payment recorded here: an
      -- issued invoice can no longer be edited. One that was changed, here or there, is not issued by this step, and
      -- the receipt says so (draftKeptHere). The Autogiro number a draft carries from
      -- the customer's mandate goes, as on an invoice imported already issued:
      -- the document the customer got never announced a debit. That document also
      -- says what the customer was asked to pay: the exact total, whatever the
      -- company's or the draft's öresavrundning says here.
      issued:=false;
      kept:=false;
      IF c.resource='salesInvoices' AND NOT was_new
        AND row_data->>'status' IN ('sent','overdue','paid','partially_paid','credited') THEN
        UPDATE invoices SET status=row_data->>'status',paid_amount=(row_data->>'paid_amount')::numeric,
          remaining_amount=(row_data->>'remaining_amount')::numeric,
          paid_at=NULLIF(row_data->>'paid_at','')::timestamptz,autogiro_payer_number=NULL,
          ore_rounding=COALESCE((row_data->>'ore_rounding')::boolean,ore_rounding)
          WHERE id=target AND company_id=j.company_id AND status='draft' AND document_type='invoice'
            AND invoice_number=row_data->>'invoice_number' AND theirs AND customer_id=party
            AND total=(row_data->>'total')::numeric AND currency=row_data->>'currency'
            AND (COALESCE((r->'warnings'->>'vatUnresolved')::boolean,false)
              OR abs(COALESCE(vat_amount,0)-COALESCE((row_data->>'vat_amount')::numeric,0))<0.01)
            AND invoice_date=(row_data->>'invoice_date')::date AND due_date=(row_data->>'due_date')::date
            AND (total>=0 OR row_data->>'status'='credited')
            AND COALESCE(paid_amount,0)=0 AND deduction_total=0
            AND NOT EXISTS(SELECT 1 FROM invoice_payments WHERE invoice_id=target);
        issued:=FOUND;
        kept:=NOT issued AND EXISTS(SELECT 1 FROM invoices WHERE id=target AND company_id=j.company_id AND status='draft');
      END IF;
      UPDATE migration_job_chunks SET target_id=target,state='imported',
        receipt=jsonb_build_object('imported',was_new,'link',r->'link','warnings',CASE WHEN reused
          THEN CASE WHEN jsonb_typeof(r->'warnings')='object' THEN r->'warnings' ELSE '{}'::jsonb END
            ||'{"numberAsPaymentReference":true}'::jsonb
          ELSE r->'warnings' END)
          ||CASE WHEN settled THEN '{"paymentStateFromProvider":true}'::jsonb ELSE '{}'::jsonb END
          ||CASE WHEN issued THEN '{"issuedAtProvider":true}'::jsonb ELSE '{}'::jsonb END
          ||CASE WHEN kept THEN '{"draftKeptHere":true}'::jsonb ELSE '{}'::jsonb END WHERE id=c.id;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS message=MESSAGE_TEXT,clash=CONSTRAINT_NAME;
      -- Another supplier invoice was registered at the same moment and took the
      -- ankomstnummer drawn here. Nothing of this record was stored, so it stays
      -- pending: the next batch judges it again and draws the next number.
      IF clash='idx_supplier_invoices_company_arrival_number' THEN CONTINUE; END IF;
      -- Codes only: Postgres constraint errors can contain source personal data.
      UPDATE migration_job_chunks SET state='needs_attention',error_phase='import',
        error_code=CASE WHEN message LIKE 'MIGRATION_%' THEN split_part(message,E'\n',1) ELSE SQLSTATE END WHERE id=c.id;
    END;
  END LOOP;
  UPDATE migration_jobs SET failures=0,error_code=NULL WHERE id=j.id;
END $$;

CREATE OR REPLACE FUNCTION public.commit_provider_migration_followup(p_job_id uuid, p_worker_id uuid, p_attempt integer, p_records jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE j public.migration_jobs; c public.migration_job_chunks; r jsonb; entry uuid; outcome jsonb; message text; si supplier_invoices; source jsonb;
  replaced uuid;
BEGIN
  j:=lock_provider_migration_job(p_job_id,p_worker_id,p_attempt);
  IF j.phase NOT IN ('link','reconcile','settle') OR jsonb_array_length(p_records)>25 THEN
    RAISE EXCEPTION 'MIGRATION_PHASE_CONFLICT'; END IF;
  FOR r IN SELECT value FROM jsonb_array_elements(p_records) LOOP
    SELECT * INTO STRICT c FROM migration_job_chunks WHERE id=(r->>'id')::uuid AND job_id=j.id FOR UPDATE;
    IF (j.phase='link' AND c.state<>'imported') OR (j.phase='reconcile' AND c.state<>'linked')
      OR (j.phase='settle' AND c.state<>'planned') THEN CONTINUE; END IF;
    BEGIN
      IF r ? 'error' THEN RAISE EXCEPTION '%',r->>'error'; END IF;
      IF j.phase='link' THEN
        entry:=NULLIF(r->>'journal_entry_id','')::uuid;
        IF entry IS NOT NULL THEN
          IF NOT EXISTS(SELECT 1 FROM journal_entries WHERE id=entry AND company_id=j.company_id AND status='posted') THEN
            RAISE EXCEPTION 'MIGRATION_VOUCHER_UNAVAILABLE'; END IF;
          IF EXISTS(SELECT 1 FROM invoices WHERE company_id=j.company_id AND journal_entry_id=entry AND id<>c.target_id)
            OR EXISTS(SELECT 1 FROM supplier_invoices WHERE company_id=j.company_id AND registration_journal_entry_id=entry AND id<>c.target_id) THEN
            RAISE EXCEPTION 'MIGRATION_REGISTRATION_AMBIGUOUS'; END IF;
          -- A matching source ref on multiple invoices is ambiguous across the
          -- whole job, including invoices in other worker batches.
          IF (SELECT count(*) FROM migration_job_chunks other
            JOIN journal_entries e ON e.id=entry
            JOIN fiscal_periods fp ON fp.id=e.fiscal_period_id
            WHERE other.job_id=j.id AND other.target_id IS NOT NULL
              AND other.receipt->'link'->'sourceVoucher'=c.receipt->'link'->'sourceVoucher'
              AND COALESCE((other.receipt#>>'{link,sourceVoucher,date}')::date,(other.receipt->'link'->>'invoiceDate')::date) BETWEEN fp.period_start AND fp.period_end)>1 THEN
            RAISE EXCEPTION 'MIGRATION_REGISTRATION_AMBIGUOUS'; END IF;
          -- A link that moves from the reversed copy an SIE re-sync left: only
          -- the same source voucher, proven here, never the worker's word.
          replaced:=NULLIF(r#>>'{report,replacesJournalEntryId}','')::uuid;
          IF replaced IS NOT NULL AND NOT EXISTS(SELECT 1 FROM journal_entries rev
              JOIN journal_entries tgt ON tgt.id=entry AND tgt.company_id=j.company_id
              WHERE rev.id=replaced AND rev.company_id=j.company_id AND rev.status='reversed'
                AND rev.fiscal_period_id=tgt.fiscal_period_id
                AND rev.source_voucher_number=tgt.source_voucher_number
                AND upper(rev.source_voucher_series)=upper(tgt.source_voucher_series)) THEN
            RAISE EXCEPTION 'MIGRATION_VOUCHER_UNAVAILABLE'; END IF;
          IF c.resource='salesInvoices' THEN
            -- A draft the source booked was issued there: the link marks it
            -- sent in the same row write (invoices_draft_has_no_verifikat), and it
            -- asks for the exact total the source's document states.
            -- The second UPDATE then finds the link set and changes nothing.
            UPDATE invoices SET journal_entry_id=entry,status='sent',ore_rounding=false WHERE id=c.target_id AND company_id=j.company_id
              AND journal_entry_id IS NULL AND status='draft';
            UPDATE invoices SET journal_entry_id=entry WHERE id=c.target_id AND company_id=j.company_id
              AND (journal_entry_id IS NULL OR journal_entry_id=replaced);
          ELSIF r#>>'{report,linkType}' IS DISTINCT FROM 'settlement' THEN
            UPDATE supplier_invoices SET registration_journal_entry_id=entry
              WHERE id=c.target_id AND company_id=j.company_id
                AND (registration_journal_entry_id IS NULL OR registration_journal_entry_id=replaced);
          END IF;
        END IF;
        IF j.provider='bokio' AND c.resource='supplierInvoices' AND c.receipt#>'{link,bokioSource}' IS NOT NULL THEN
          SELECT * INTO STRICT si FROM supplier_invoices WHERE id=c.target_id AND company_id=j.company_id;
          source:=c.receipt#>'{link,bokioSource}' || jsonb_build_object('supplier_id',si.supplier_id);
          outcome:=complete_bokio_supplier_invoice(j.company_id,j.consent_id,si.id,j.id,source,
            jsonb_build_object('updated_at',si.updated_at,'total',si.total,'supplier_id',si.supplier_id),
            jsonb_build_object('origin','import') || CASE WHEN entry IS NOT NULL AND r#>>'{report,linkType}'='settlement'
              THEN jsonb_build_object('voucher_id',entry,'voucher_kind','cash_purchase') ELSE '{}'::jsonb END,false);
          IF outcome->>'outcome'='concurrent_change' OR (outcome->'settlement' IS NOT NULL AND outcome->'settlement'<>'null'::jsonb
            AND NOT COALESCE((outcome#>>'{settlement,ok}')::boolean,false)
            AND outcome#>>'{settlement,code}'<>'ATTACH_SI_SETTLEMENT_ALREADY_LINKED') THEN
            RAISE EXCEPTION 'MIGRATION_BOKIO_COMPLETION_REJECTED'; END IF;
        END IF;
        UPDATE migration_job_chunks SET state=CASE WHEN resource='supplierInvoices' THEN 'linked' ELSE 'done' END,
          receipt=(receipt-'review'-'previous_error_code')||jsonb_build_object('registration',r->'report') WHERE id=c.id;
      ELSIF j.phase='reconcile' THEN
        UPDATE migration_job_chunks SET state='planned',
          receipt=(receipt-'review'-'previous_error_code')||jsonb_build_object('payment',r->'payment') WHERE id=c.id;
      ELSE
        entry:=NULLIF(c.receipt->'payment'->>'journal_entry_id','')::uuid;
        IF entry IS NOT NULL THEN
          IF (SELECT count(*) FROM migration_job_chunks WHERE job_id=j.id
            AND receipt->'payment'->>'journal_entry_id'=entry::text)>1 THEN
            RAISE EXCEPTION 'MIGRATION_PAYMENT_AMBIGUOUS'; END IF;
          IF EXISTS(SELECT 1 FROM supplier_invoice_payments WHERE company_id=j.company_id AND journal_entry_id=entry) THEN
            RAISE EXCEPTION 'MIGRATION_PAYMENT_AMBIGUOUS'; END IF;
          outcome:=link_supplier_invoice_to_voucher(c.target_id,entry,j.user_id,j.company_id,'Provider migration',
            p_link_basis=>c.receipt#>>'{payment,link_basis}');
          IF NOT COALESCE((outcome->>'ok')::boolean,false) THEN
            RAISE EXCEPTION 'MIGRATION_PAYMENT_REJECTED'; END IF;
        END IF;
        UPDATE migration_job_chunks SET state='done',receipt=receipt-'review'-'previous_error_code' WHERE id=c.id;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS message=MESSAGE_TEXT;
      -- Codes only: Postgres constraint errors can contain source personal
      -- data. A code raised by name keeps that name; anything else its
      -- SQLSTATE. The review detail the worker sent (receipt.review) explains
      -- a review outcome; one left from an earlier attempt is cleared.
      UPDATE migration_job_chunks SET state='needs_attention',error_phase=j.phase,
        error_code=COALESCE(substring(message FROM '^((?:MIGRATION|BOKIO|PROVIDER)_[A-Z0-9_]+)'),SQLSTATE),
        receipt=CASE WHEN jsonb_typeof(r->'review')='object' THEN receipt||jsonb_build_object('review',r->'review')
          ELSE receipt-'review' END
        WHERE id=c.id;
    END;
  END LOOP;
END $function$;

NOTIFY pgrst, 'reload schema';
