-- Every fixture and mutation is rolled back. Run only against an already
-- migrated test database (migration 20261217070914 or later).
--
-- A sales invoice an earlier import stored as a draft, and that the provider
-- says went out, is found again by a later register job (adopted on its
-- number, or by its source map). The job keeps the stored header and gives it
-- the status and the payment columns the import writes for a new row: sent,
-- paid, part paid, or credited for a credit note, paired by the import or not.
-- A draft the provider still calls a draft or has voided, one that is no longer
-- the provider's invoice (number, dates, customer), and one with a deduction or
-- a payment here is left exactly as it is, one condition at a time. No
-- verifikat and no payment row is written, and no issued invoice keeps the
-- Autogiro number its draft took from the customer's mandate.
BEGIN;
DO $$
DECLARE
  u uuid:=gen_random_uuid(); company uuid:=gen_random_uuid(); consent uuid:=gen_random_uuid(); worker uuid:=gen_random_uuid();
  j public.migration_jobs; customer uuid; other_customer uuid; base jsonb; stored jsonb; credit jsonb; probe record; pages jsonb;
  before jsonb; entries_before bigint; payments_before bigint; wrong text;
BEGIN
  INSERT INTO auth.users(id,email,instance_id) VALUES(u,u||'@test.invalid','00000000-0000-0000-0000-000000000000');
  INSERT INTO companies(id,name,entity_type,created_by) VALUES(company,'Draft issued since test','aktiebolag',u);
  INSERT INTO company_members(company_id,user_id,role) VALUES(company,u,'owner');
  INSERT INTO provider_consents(id,company_id,name,provider,org_number,status) VALUES(consent,company,'Draft issued since test','fortnox','556000-0005',1);
  INSERT INTO provider_consent_tokens(consent_id,provider,access_token) VALUES(consent,'fortnox','not-a-real-token');
  INSERT INTO sie_imports(company_id,user_id,filename,file_hash,sie_type,status)
    VALUES(company,u,'test.se',md5(company::text),4,'completed');
  INSERT INTO fiscal_periods(user_id,company_id,name,period_start,period_end,is_closed)
    VALUES(u,company,'2026','2026-01-01','2026-12-31',false);
  PERFORM set_config('request.jwt.claims','{"role":"service_role"}',true);
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  SET LOCAL ROLE service_role;

  customer:=insert_provider_migration_row('customers',jsonb_build_object('company_id',company,'user_id',u,
    'name','Kund AB','customer_type','swedish_business','org_number','5560000013'));
  other_customer:=insert_provider_migration_row('customers',jsonb_build_object('company_id',company,'user_id',u,
    'name','Annan Kund AB','customer_type','swedish_business'));
  -- The customer pays by Autogiro, so every draft to it carries the number.
  INSERT INTO autogiro_mandates(company_id,customer_id,payer_number,status,source) VALUES(company,customer,'1001','active','manual');

  -- What the earlier import left: drafts, nothing paid, no verifikat.
  stored:=jsonb_build_object('company_id',company,'user_id',u,'customer_id',customer,'document_type','invoice',
    'invoice_date','2026-08-14','due_date','2026-09-13','currency','SEK','subtotal',1000,'subtotal_sek',1000,
    'vat_amount',250,'vat_amount_sek',250,'total',1250,'total_sek',1250,'vat_treatment','standard_25','vat_rate',25,
    'status','draft','paid_amount',0,'remaining_amount',1250);
  credit:=jsonb_build_object('subtotal',-1000,'subtotal_sek',-1000,'vat_amount',-250,'vat_amount_sek',-250,
    'total',-1250,'total_sek',-1250,'remaining_amount',0);
  -- overrides: how the stored row differs. settlement: what the import reads
  -- from the provider today. mapped: found by the source map an earlier job
  -- left, else adopted on its number. expected: the status afterwards.
  CREATE TEMP TABLE fixture(label text PRIMARY KEY, source text, mapped boolean, overrides jsonb, settlement jsonb,
    expected text, id uuid) ON COMMIT DROP;
  INSERT INTO fixture(label,source,mapped,overrides,settlement,expected) VALUES
    ('paid','6001',false,'{}','{"status":"paid","paid_amount":1250,"remaining_amount":0}','paid'),
    ('sent','6002',true,'{}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','sent'),
    ('part paid','6003',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('credit note','6004',true,credit,credit||'{"status":"credited","paid_amount":0}','credited'),
    ('credited original','6005',true,'{}','{"status":"paid","paid_amount":1250,"remaining_amount":0}','paid'),
    ('paired credit note','6006',true,credit,credit||'{"status":"credited","paid_amount":0}','credited'),
    ('nothing to pay','6007',true,'{"subtotal":0,"subtotal_sek":0,"vat_amount":0,"vat_amount_sek":0,"total":0,"total_sek":0,"remaining_amount":0}',
      '{"status":"paid","paid_amount":0,"remaining_amount":0,"subtotal":0,"subtotal_sek":0,"vat_amount":0,"vat_amount_sek":0,"total":0,"total_sek":0}','paid'),
    ('still a draft','6101',true,'{}','{"status":"draft","paid_amount":0,"remaining_amount":1250}','draft'),
    ('voided','6102',true,'{}','{"status":"cancelled","paid_amount":0,"remaining_amount":0}','draft'),
    ('no number','6103',true,'{"invoice_number":null}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','draft'),
    ('numbered by its record id','6104',true,'{"invoice_number":"0f3c9d5e-record-id"}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','draft'),
    ('dated anew','6105',true,'{"invoice_date":"2026-07-01"}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','draft'),
    ('due anew','6106',true,'{"due_date":"2026-08-28"}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','draft'),
    ('another customer','6107',true,jsonb_build_object('customer_id',other_customer),'{"status":"sent","paid_amount":0,"remaining_amount":1250}','draft'),
    ('proforma','6108',true,'{"document_type":"proforma"}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','draft'),
    ('credit note read as an invoice','6109',true,credit,credit||'{"status":"sent","paid_amount":0}','draft'),
    ('deduction','6110',true,'{"deduction_total":300,"remaining_amount":950}','{"status":"paid","paid_amount":1250,"remaining_amount":0}','draft'),
    ('payment row','6111',true,'{}','{"status":"paid","paid_amount":1250,"remaining_amount":0}','draft'),
    ('paid amount','6112',true,'{"paid_amount":100,"remaining_amount":1150}','{"status":"paid","paid_amount":1250,"remaining_amount":0}','draft'),
    ('already sent','6113',true,'{"status":"sent"}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','sent');
  FOR probe IN SELECT * FROM fixture ORDER BY source LOOP
    UPDATE fixture SET id=insert_provider_migration_row('invoices',stored||jsonb_build_object('invoice_number',probe.source)
      ||probe.overrides) WHERE label=probe.label;
  END LOOP;
  INSERT INTO invoice_payments(user_id,company_id,invoice_id,payment_date,amount,currency)
    SELECT u,company,id,'2026-09-01',100,'SEK' FROM fixture WHERE label='payment row';
  -- As pairMigratedCreditNotes leaves them after an import.
  UPDATE invoices SET credited_invoice_id=(SELECT id FROM fixture WHERE label='credited original')
    WHERE id=(SELECT id FROM fixture WHERE label='paired credit note');
  ASSERT (SELECT autogiro_payer_number FROM invoices i JOIN fixture f USING(id) WHERE f.label='paid')='1001',
    'the fixture draft does not carry the Autogiro number';

  j:=create_provider_migration_job(company,u,consent,ARRAY['salesInvoices'],NULL);
  j:=claim_provider_migration_job(worker,j.id);
  SELECT jsonb_agg(jsonb_build_object('source_id',source,'payload','c','payload_hash','h')) INTO pages FROM fixture;
  PERFORM save_provider_migration_page(j.id,worker,j.attempt,'salesInvoices',1,pages,NULL);
  INSERT INTO migration_source_records(company_id,user_id,provider,account_key,resource,source_id,target_id)
    SELECT company,u,j.provider,j.account_key,'salesInvoices',source,id FROM fixture WHERE mapped;

  SELECT jsonb_object_agg(id,to_jsonb(i)-'updated_at') INTO before FROM invoices i WHERE company_id=company;
  SELECT count(*) INTO entries_before FROM journal_entries WHERE company_id=company;
  SELECT count(*) INTO payments_before FROM invoice_payments WHERE company_id=company;

  -- The shape entity-mapper.ts mapSalesInvoice hands the worker.
  base:=stored-'company_id'-'user_id'-'customer_id'||'{"notes":null,"paid_at":null}'::jsonb;
  FOR probe IN SELECT * FROM fixture ORDER BY source LOOP
    PERFORM commit_provider_migration_records(j.id,worker,j.attempt,jsonb_build_array(jsonb_build_object(
      'id',(SELECT id FROM migration_job_chunks WHERE job_id=j.id AND source_id=probe.source),
      'party_source_id','cust-1','party',jsonb_build_object('name','Kund AB','org_number','5560000013'),
      'row',base||probe.settlement||jsonb_build_object('invoice_number',probe.source),'items','[]'::jsonb,
      'link',jsonb_build_object('kind','customer','invoiceDate','2026-08-14','totalSek',1250))));
  END LOOP;

  SELECT string_agg(format('%s: %s %s',f.label,c.state,c.error_code),'; ') INTO wrong
    FROM fixture f JOIN migration_job_chunks c ON c.job_id=j.id AND c.source_id=f.source
    WHERE c.state<>'imported' OR c.target_id<>f.id OR (c.receipt->>'imported')::boolean;
  ASSERT wrong IS NULL,'a record did not take its stored invoice: '||wrong;
  ASSERT (SELECT count(*) FROM invoices WHERE company_id=company)=(SELECT count(*) FROM fixture),
    'the job inserted an invoice a second time';

  SELECT string_agg(format('%s: %s, expected %s',f.label,i.status,f.expected),'; ' ORDER BY f.source) INTO wrong
    FROM fixture f JOIN invoices i ON i.id=f.id WHERE i.status<>f.expected;
  ASSERT wrong IS NULL,wrong;

  -- An issued one took the provider's amounts and nothing else: the header and
  -- the pairing stay, and the Autogiro number is gone (ore_rounding is frozen
  -- when an invoice is issued, as on every other way to issue one).
  SELECT string_agg(f.label,', ') INTO wrong FROM fixture f JOIN invoices i ON i.id=f.id
    WHERE f.source<'6100' AND (i.paid_amount<>(f.settlement->>'paid_amount')::numeric
      OR i.remaining_amount<>(f.settlement->>'remaining_amount')::numeric OR i.paid_at IS NOT NULL
      OR i.autogiro_payer_number IS NOT NULL OR i.journal_entry_id IS NOT NULL
      OR to_jsonb(i)-ARRAY['updated_at','status','paid_amount','remaining_amount','autogiro_payer_number','ore_rounding']
        <>(before->f.id::text)-ARRAY['status','paid_amount','remaining_amount','autogiro_payer_number','ore_rounding']);
  ASSERT wrong IS NULL,'issued with something else changed: '||wrong;
  -- Every other row is exactly as it was.
  SELECT string_agg(f.label,', ') INTO wrong FROM fixture f JOIN invoices i ON i.id=f.id
    WHERE f.source>'6100' AND to_jsonb(i)-'updated_at'<>before->f.id::text;
  ASSERT wrong IS NULL,'changed although it should not: '||wrong;

  -- The receipt of each draft the provider issued says so, and only those.
  SELECT string_agg(f.label,', ') INTO wrong FROM fixture f JOIN migration_job_chunks c ON c.job_id=j.id AND c.source_id=f.source
    WHERE COALESCE((c.receipt->>'issuedAtProvider')::boolean,false)<>(f.source<'6100');
  ASSERT wrong IS NULL,'the receipt is wrong for: '||wrong;
  ASSERT (SELECT count(*) FROM journal_entries WHERE company_id=company)=entries_before,'a verifikat was written';
  ASSERT (SELECT count(*) FROM invoice_payments WHERE company_id=company)=payments_before,'a payment row was written';
END $$;
ROLLBACK;
