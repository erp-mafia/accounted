-- Every fixture and mutation is rolled back. Run only against an already
-- migrated test database (migration 20261229041723 or later).
--
-- A sales invoice an earlier import stored as a draft, and that the provider
-- says went out, is found again by a later register job (adopted on its
-- number, or by its source map). The job keeps the stored header and gives it
-- the status, the payment columns and the öresavrundning the import writes for
-- a new row: sent, paid, part paid, or credited for a credit note, paired by
-- the import or not, and none of them asks for whole kronor.
-- A draft the provider still calls a draft or has voided, one that is no longer
-- the provider's invoice (number, dates, customer, VAT), and one with a deduction or
-- a payment here is left exactly as it is, one condition at a time. A later
-- job moves on an invoice the import left part paid when the provider reports
-- more paid, and no other part-paid one. No verifikat and no payment row is
-- written, and no issued invoice keeps the Autogiro number its draft took from
-- the customer's mandate.
BEGIN;
DO $$
DECLARE
  u uuid:=gen_random_uuid(); company uuid:=gen_random_uuid(); consent uuid:=gen_random_uuid(); worker uuid:=gen_random_uuid();
  j public.migration_jobs; customer uuid; other_customer uuid; other_job uuid; base jsonb; stored jsonb; credit jsonb; probe record; pages jsonb;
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
    expected text, id uuid, party_source text NOT NULL DEFAULT 'cust-1', party_org text DEFAULT '5560000013',
    party_name text NOT NULL DEFAULT 'Kund AB', warnings jsonb NOT NULL DEFAULT '{}') ON COMMIT DROP;
  INSERT INTO fixture(label,source,mapped,overrides,settlement,expected) VALUES
    ('paid','6001',false,'{}','{"status":"paid","paid_amount":1250,"remaining_amount":0}','paid'),
    ('sent','6002',true,'{"ore_rounding":true}','{"status":"sent","paid_amount":0,"remaining_amount":1250}','sent'),
    ('part paid','6003',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('credit note','6004',true,credit,credit||'{"status":"credited","paid_amount":0}','credited'),
    ('credited original','6005',true,'{}','{"status":"paid","paid_amount":1250,"remaining_amount":0}','paid'),
    ('paired credit note','6006',true,credit,credit||'{"status":"credited","paid_amount":0}','credited'),
    ('nothing to pay','6007',true,'{"subtotal":0,"subtotal_sek":0,"vat_amount":0,"vat_amount_sek":0,"total":0,"total_sek":0,"remaining_amount":0}',
      '{"status":"paid","paid_amount":0,"remaining_amount":0,"subtotal":0,"subtotal_sek":0,"vat_amount":0,"vat_amount_sek":0,"total":0,"total_sek":0}','paid'),
    ('part paid, then here','6008',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid, no more since','6009',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid, matched here','6010',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid, as a first import leaves it','6011',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid, customer changed here','6013',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid, now another organization','6014',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid by another account','6015',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid by another record','6016',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('part paid, from an open one','6012',true,'{}','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','partially_paid'),
    ('overdue','6019',true,'{}','{"status":"overdue","paid_amount":0,"remaining_amount":1250}','overdue'),
    ('sent, its VAT not readable','6018',true,'{}','{"status":"sent","paid_amount":0,"remaining_amount":1250,"vat_amount":0}','sent'),
    ('another VAT in the same total','6117',true,'{}','{"status":"sent","paid_amount":0,"remaining_amount":1250,"subtotal":1116.07,"vat_amount":133.93}','draft'),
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
  -- Adopted on the number, so the stored customer is lent to the record: the
  -- provider's own customer has another card here, is another organization, or
  -- states no org number and has another name. With the same name it is him.
  INSERT INTO fixture(label,source,mapped,overrides,settlement,expected,party_source,party_org,party_name) VALUES
    ('adopted, same name and no org number','6017',false,jsonb_build_object('customer_id',other_customer),
      '{"status":"paid","paid_amount":1250,"remaining_amount":0}','paid','cust-3',NULL,' annan  kund AB'),
    ('adopted, another name and no org number','6116',false,'{}',
      '{"status":"paid","paid_amount":1250,"remaining_amount":0}','draft','cust-4',NULL,'Tredje Kund AB'),
    ('adopted, another card','6114',false,jsonb_build_object('customer_id',other_customer),
      '{"status":"paid","paid_amount":1250,"remaining_amount":0}','draft','cust-1','5560000013','Kund AB'),
    ('adopted, another organization','6115',false,'{}','{"status":"paid","paid_amount":1250,"remaining_amount":0}',
      'draft','cust-2','5560000021','Kund AB');
  UPDATE fixture SET warnings='{"vatUnresolved":true}' WHERE source='6018';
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
      'party_source_id',probe.party_source,'party',jsonb_build_object('name',probe.party_name,'org_number',probe.party_org),
      'row',base||probe.settlement||jsonb_build_object('invoice_number',probe.source,
        'ore_rounding',CASE WHEN probe.settlement->>'status'<>'draft' THEN false END),'items','[]'::jsonb,
      'warnings',probe.warnings,'link',jsonb_build_object('kind','customer','invoiceDate','2026-08-14','totalSek',1250))));
  END LOOP;

  SELECT string_agg(format('%s: %s %s',f.label,c.state,c.error_code),'; ') INTO wrong
    FROM fixture f LEFT JOIN migration_job_chunks c ON c.job_id=j.id AND c.source_id=f.source
    WHERE c.state IS DISTINCT FROM 'imported' OR c.target_id IS DISTINCT FROM f.id OR c.receipt->>'imported' IS DISTINCT FROM 'false';
  ASSERT wrong IS NULL,'a record did not take its stored invoice: '||wrong;
  ASSERT (SELECT count(*) FROM invoices WHERE company_id=company)=(SELECT count(*) FROM fixture),
    'the job inserted an invoice a second time';

  SELECT string_agg(format('%s: %s, expected %s',f.label,i.status,f.expected),'; ' ORDER BY f.source) INTO wrong
    FROM fixture f JOIN invoices i ON i.id=f.id WHERE i.status<>f.expected;
  ASSERT wrong IS NULL,wrong;

  -- An issued one took the provider's amounts and nothing else: the header and
  -- the pairing stay, and the Autogiro number is gone. It asks for its exact
  -- total, as the provider's document does, and not for whole kronor by the
  -- company's setting or by the choice the draft had here (6002).
  SELECT string_agg(f.label,', ') INTO wrong FROM fixture f JOIN invoices i ON i.id=f.id
    WHERE f.source<'6100' AND (i.paid_amount IS DISTINCT FROM (f.settlement->>'paid_amount')::numeric
      OR i.remaining_amount IS DISTINCT FROM (f.settlement->>'remaining_amount')::numeric OR i.paid_at IS NOT NULL
      OR i.autogiro_payer_number IS NOT NULL OR i.journal_entry_id IS NOT NULL
      OR i.ore_rounding IS DISTINCT FROM false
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
  -- One the provider says went out and that stayed a draft is named too: not
  -- the one it still calls a draft, the one it voided, or the one sent here.
  SELECT string_agg(f.label,', ') INTO wrong FROM fixture f JOIN migration_job_chunks c ON c.job_id=j.id AND c.source_id=f.source
    WHERE COALESCE((c.receipt->>'draftKeptHere')::boolean,false)<>(f.source>'6100' AND f.source NOT IN ('6101','6102','6113'));
  ASSERT wrong IS NULL,'a draft left here is not named in the receipt: '||wrong;

  -- A later job, after the customer paid the rest at the provider. 6008 has a
  -- payment here since, 6010 a bank row matched to it whose payment row is not
  -- there yet, and 6201 was part paid here with no payment row. The receipts of
  -- 6011 and 6012 read as the import's other two ways to write a part payment.
  -- 6013 moved to another customer here, 6014 is another organization's at the
  -- provider now, and the part payment of 6015 and 6016 came from another
  -- provider account and from another record. 6116 stayed a draft although its
  -- provider customer is mapped since the first job. The import itself wrote
  -- 6101, whose customer got another name at the provider and has no org number
  -- there: it is still the provider's.
  UPDATE invoices SET paid_amount=600,remaining_amount=650 WHERE id=(SELECT id FROM fixture WHERE source='6008');
  INSERT INTO invoice_payments(user_id,company_id,invoice_id,payment_date,amount,currency)
    SELECT u,company,id,'2026-10-01',100,'SEK' FROM fixture WHERE source='6008';
  INSERT INTO transactions(user_id,company_id,date,description,amount,currency,invoice_id)
    SELECT u,company,'2026-10-01','Inbetalning',100,'SEK',id FROM fixture WHERE source='6010';
  UPDATE migration_job_chunks SET receipt=receipt-'issuedAtProvider'||CASE source_id
    WHEN '6011' THEN '{"imported":true}'::jsonb ELSE '{"paymentStateFromProvider":true}'::jsonb END
    WHERE job_id=j.id AND source_id IN ('6011','6012');
  UPDATE migration_job_chunks SET receipt=receipt||'{"imported":true}'::jsonb WHERE job_id=j.id AND source_id='6101';
  UPDATE invoices SET customer_id=other_customer WHERE id=(SELECT id FROM fixture WHERE source='6013');
  INSERT INTO migration_jobs(company_id,user_id,consent_id,provider,account_key,resources,state,phase)
    VALUES(company,u,consent,j.provider,'another-account',ARRAY['salesInvoices'],'completed','completed') RETURNING id INTO other_job;
  UPDATE migration_job_chunks SET job_id=other_job WHERE job_id=j.id AND source_id='6015';
  UPDATE migration_job_chunks SET source_id='another-record' WHERE job_id=j.id AND source_id='6016';
  CREATE TEMP TABLE later(source text PRIMARY KEY, settlement jsonb, expected jsonb, id uuid,
    party_source text NOT NULL DEFAULT 'cust-1', party_org text DEFAULT '5560000013', party_name text NOT NULL DEFAULT 'Kund AB') ON COMMIT DROP;
  INSERT INTO later SELECT v.source,v.settlement,v.expected,f.id FROM (VALUES
    ('6003','{"status":"paid","paid_amount":1250,"remaining_amount":0}'::jsonb,'["paid",1250,0,true]'::jsonb),
    ('6008','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["partially_paid",600,650,false]'),
    ('6009','{"status":"partially_paid","paid_amount":500,"remaining_amount":750}','["partially_paid",500,750,false]'),
    ('6010','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["partially_paid",500,750,false]'),
    ('6011','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["paid",1250,0,true]'),
    ('6012','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["paid",1250,0,true]'),
    ('6013','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["partially_paid",500,750,false]'),
    ('6014','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["partially_paid",500,750,false]'),
    ('6015','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["partially_paid",500,750,false]'),
    ('6016','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["partially_paid",500,750,false]'),
    ('6101','{"status":"sent","paid_amount":0,"remaining_amount":1250}','["sent",0,1250,false]'),
    ('6116','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["draft",0,1250,false]')
  ) v(source,settlement,expected) JOIN fixture f USING(source);
  INSERT INTO later VALUES('6201','{"status":"paid","paid_amount":1250,"remaining_amount":0}','["partially_paid",400,850,false]',
    insert_provider_migration_row('invoices',stored||'{"invoice_number":"6201","status":"partially_paid","paid_amount":400,"remaining_amount":850,"ore_rounding":false}'));
  UPDATE later SET party_org='5560000021' WHERE source='6014';
  UPDATE later SET party_org=NULL,party_name='Kund i Norr AB' WHERE source='6101';
  UPDATE later SET party_source='cust-4',party_org=NULL,party_name='Tredje Kund AB' WHERE source='6116';
  SELECT count(*) INTO payments_before FROM invoice_payments WHERE company_id=company;
  UPDATE migration_jobs SET state='completed',phase='completed',worker_id=NULL,lease_until=NULL WHERE id=j.id;
  j:=create_provider_migration_job(company,u,consent,ARRAY['salesInvoices'],NULL);
  j:=claim_provider_migration_job(worker,j.id);
  SELECT jsonb_agg(jsonb_build_object('source_id',source,'payload','c','payload_hash','h')) INTO pages FROM later;
  PERFORM save_provider_migration_page(j.id,worker,j.attempt,'salesInvoices',1,pages,NULL);
  FOR probe IN SELECT * FROM later ORDER BY source LOOP
    PERFORM commit_provider_migration_records(j.id,worker,j.attempt,jsonb_build_array(jsonb_build_object(
      'id',(SELECT id FROM migration_job_chunks WHERE job_id=j.id AND source_id=probe.source),
      'party_source_id',probe.party_source,'party',jsonb_build_object('name',probe.party_name,'org_number',probe.party_org),
      'row',base||probe.settlement||jsonb_build_object('invoice_number',probe.source),'items','[]'::jsonb,
      'link',jsonb_build_object('kind','customer','invoiceDate','2026-08-14','totalSek',1250))));
  END LOOP;
  SELECT string_agg(format('%s: %s %s',l.source,c.state,got.state),'; ' ORDER BY l.source) INTO wrong
    FROM later l LEFT JOIN migration_job_chunks c ON c.job_id=j.id AND c.source_id=l.source JOIN invoices i ON i.id=l.id
    CROSS JOIN LATERAL (SELECT jsonb_build_array(i.status,i.paid_amount,i.remaining_amount,
      COALESCE((c.receipt->>'paymentStateFromProvider')::boolean,false)) AS state) got
    WHERE c.state IS DISTINCT FROM 'imported' OR got.state IS DISTINCT FROM l.expected;
  ASSERT wrong IS NULL,'the later job left an invoice wrong: '||wrong;
  -- A new row stored as issued keeps the choice it came with. A record that
  -- brings none (6101) leaves the draft its own: empty, it takes the setting.
  ASSERT (SELECT i.ore_rounding IS FALSE FROM invoices i JOIN later l USING(id) WHERE l.source='6201'),'a new issued row asks for whole kronor';
  ASSERT (SELECT i.ore_rounding IS TRUE FROM invoices i JOIN later l USING(id) WHERE l.source='6101'),'a record without a choice was given one';
  ASSERT (SELECT count(*) FROM journal_entries WHERE company_id=company)=entries_before,'a verifikat was written';
  ASSERT (SELECT count(*) FROM invoice_payments WHERE company_id=company)=payments_before,'a payment row was written';
END $$;
ROLLBACK;
