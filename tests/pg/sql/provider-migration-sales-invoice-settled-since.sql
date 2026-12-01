-- Every fixture and mutation is rolled back. Run only against an already
-- migrated test database (migration 20261201193000 or later).
--
-- A sales invoice an earlier import stored while it was open, and that the
-- customer has paid at the provider since, is found again by a later register
-- job (adopted on its number, or by its source map). The job keeps the stored
-- header, and takes the payment state the import reads for a new row from the
-- provider's settlement: paid, or part paid. An invoice still open at the
-- provider, and one whose payment something here already decided (a payment
-- recorded, a credit note, a household deduction, a write-off, an autogiro
-- debit), is left exactly as it is, one condition at a time. No verifikat and
-- no payment row is written, and the registration link stays.
BEGIN;
DO $$
DECLARE
  u uuid:=gen_random_uuid(); company uuid:=gen_random_uuid(); consent uuid:=gen_random_uuid(); worker uuid:=gen_random_uuid();
  j public.migration_jobs; fy uuid:=gen_random_uuid(); customer uuid; base jsonb; stored jsonb; probe record;
  settled uuid; part_paid uuid; still_open uuid; paid_here uuid; deducted uuid; dated uuid;
  payment_row uuid; credited uuid; credit_note uuid; written_off uuid; on_autogiro uuid;
  voucher uuid; voucher_number integer:=0; entries_before bigint; payments_before bigint; pages jsonb;
BEGIN
  INSERT INTO auth.users(id,email,instance_id) VALUES(u,u||'@test.invalid','00000000-0000-0000-0000-000000000000');
  INSERT INTO companies(id,name,entity_type,created_by) VALUES(company,'Sales invoice settled since test','aktiebolag',u);
  INSERT INTO company_members(company_id,user_id,role) VALUES(company,u,'owner');
  INSERT INTO provider_consents(id,company_id,name,provider,org_number,status) VALUES(consent,company,'Sales invoice settled since test','fortnox','556000-0005',1);
  INSERT INTO provider_consent_tokens(consent_id,provider,access_token) VALUES(consent,'fortnox','not-a-real-token');
  INSERT INTO sie_imports(company_id,user_id,filename,file_hash,sie_type,status)
    VALUES(company,u,'test.se',md5(company::text),4,'completed');
  INSERT INTO fiscal_periods(id,user_id,company_id,name,period_start,period_end,is_closed)
    VALUES(fy,u,company,'2026','2026-01-01','2026-12-31',false);
  PERFORM set_config('request.jwt.claims','{"role":"service_role"}',true);
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  SET LOCAL ROLE service_role;

  customer:=insert_provider_migration_row('customers',jsonb_build_object('company_id',company,'user_id',u,
    'name','Kund AB','customer_type','swedish_business','org_number','5560000013'));

  -- What the earlier import left: open invoices, nothing paid, each registered
  -- to a verifikat of its own.
  CREATE TEMP TABLE fixture_invoice(label text PRIMARY KEY, number text, id uuid) ON COMMIT DROP;
  stored:=jsonb_build_object('company_id',company,'user_id',u,'customer_id',customer,'document_type','invoice',
    'invoice_date','2026-08-14','due_date','2026-09-13','currency','SEK','subtotal',1000,'subtotal_sek',1000,
    'vat_amount',250,'vat_amount_sek',250,'total',1250,'total_sek',1250,'vat_treatment','standard_25','vat_rate',25,
    'status','sent','paid_amount',0,'remaining_amount',1250);
  FOR probe IN SELECT * FROM (VALUES
    ('settled','5001','{}'::jsonb),
    ('part_paid','5002','{"status":"overdue"}'::jsonb),
    ('still_open','5003','{}'::jsonb),
    ('paid_here','5004','{"status":"partially_paid","paid_amount":400,"remaining_amount":850}'::jsonb),
    ('deducted','5005','{"deduction_total":300,"remaining_amount":950}'::jsonb),
    ('dated','5006','{}'::jsonb),
    ('payment_row','5007','{}'::jsonb),
    ('credited','5008','{}'::jsonb),
    ('written_off','5009','{}'::jsonb),
    ('on_autogiro','5010','{}'::jsonb)
  ) AS f(label,number,overrides) LOOP
    voucher_number:=voucher_number+1;
    INSERT INTO journal_entries(user_id,company_id,fiscal_period_id,voucher_number,voucher_series,entry_date,description,
      source_type,status) VALUES(u,company,fy,voucher_number,'B','2026-08-14','Kundfaktura','invoice_created','draft')
      RETURNING id INTO voucher;
    INSERT INTO fixture_invoice VALUES(probe.label,probe.number,insert_provider_migration_row('invoices',stored
      ||probe.overrides||jsonb_build_object('invoice_number',probe.number,'journal_entry_id',voucher)));
  END LOOP;
  SELECT id INTO settled FROM fixture_invoice WHERE label='settled';
  SELECT id INTO part_paid FROM fixture_invoice WHERE label='part_paid';
  SELECT id INTO still_open FROM fixture_invoice WHERE label='still_open';
  SELECT id INTO paid_here FROM fixture_invoice WHERE label='paid_here';
  SELECT id INTO deducted FROM fixture_invoice WHERE label='deducted';
  SELECT id INTO dated FROM fixture_invoice WHERE label='dated';
  SELECT id INTO payment_row FROM fixture_invoice WHERE label='payment_row';
  SELECT id INTO credited FROM fixture_invoice WHERE label='credited';
  SELECT id INTO written_off FROM fixture_invoice WHERE label='written_off';
  SELECT id INTO on_autogiro FROM fixture_invoice WHERE label='on_autogiro';
  -- A part of 5004 was paid here, against its own payment row; 5007 has a
  -- payment row and nothing else that says so.
  INSERT INTO invoice_payments(user_id,company_id,invoice_id,payment_date,amount,currency)
    VALUES(u,company,paid_here,'2026-09-01',400,'SEK'),(u,company,payment_row,'2026-09-01',100,'SEK');
  -- 5008 is credited here by a credit note that was sent.
  credit_note:=insert_provider_migration_row('invoices',stored||jsonb_build_object('invoice_number','K5008',
    'credited_invoice_id',credited,'subtotal',-1000,'subtotal_sek',-1000,'vat_amount',-250,'vat_amount_sek',-250,
    'total',-1250,'total_sek',-1250,'remaining_amount',0));
  INSERT INTO fixture_invoice VALUES('credit_note','K5008',credit_note);
  -- 5009 is reserved as doubtful here.
  voucher_number:=voucher_number+1;
  INSERT INTO journal_entries(user_id,company_id,fiscal_period_id,voucher_number,voucher_series,entry_date,description,
    source_type,status) VALUES(u,company,fy,voucher_number,'B','2026-11-01','Befarad kundförlust','manual','draft')
    RETURNING id INTO voucher;
  INSERT INTO invoice_write_offs(id,company_id,invoice_id,kind,entry_date,amount,net_amount,vat_amount,reason,journal_entry_id)
    VALUES(gen_random_uuid(),company,written_off,'doubtful','2026-11-01',1000,1000,0,'Befarad',voucher);
  -- 5010 has an autogiro debit sent to the bank.
  INSERT INTO autogiro_debits(company_id,invoice_id,payer_number,amount,debit_date,reference,status)
    VALUES(company,on_autogiro,'1001',1250,'2026-09-13','5010','sent');

  j:=create_provider_migration_job(company,u,consent,ARRAY['salesInvoices'],NULL);
  j:=claim_provider_migration_job(worker,j.id);
  SELECT jsonb_agg(jsonb_build_object('source_id',number,'payload','c','payload_hash','h')) INTO pages FROM fixture_invoice;
  PERFORM save_provider_migration_page(j.id,worker,j.attempt,'salesInvoices',1,pages,NULL);
  -- 5002 was stored by an earlier job of this account, which left its source map.
  INSERT INTO migration_source_records(company_id,user_id,provider,account_key,resource,source_id,target_id)
    VALUES(company,u,j.provider,j.account_key,'salesInvoices','5002',part_paid);

  SELECT count(*) INTO entries_before FROM journal_entries WHERE company_id=company;
  SELECT count(*) INTO payments_before FROM invoice_payments WHERE company_id=company;

  -- The shape entity-mapper.ts mapSalesInvoice hands the worker, with the
  -- payment columns resolveInvoiceSettlement read from the provider today.
  -- The credit note's record says paid too, which the mapper never sends for
  -- one: its own guard is what keeps it as it is.
  base:=jsonb_build_object('invoice_date','2026-08-14','due_date','2026-09-13','currency','SEK','subtotal',1000,
    'subtotal_sek',1000,'vat_amount',250,'vat_amount_sek',250,'total',1250,'total_sek',1250,
    'vat_treatment','standard_25','vat_rate',25,'document_type','invoice','notes',NULL);
  CREATE TEMP TABLE fixture_record(source text PRIMARY KEY, settlement jsonb) ON COMMIT DROP;
  INSERT INTO fixture_record VALUES
    ('5001','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null}'),
    ('5002','{"status":"partially_paid","paid_amount":500,"remaining_amount":750,"paid_at":null}'),
    ('5003','{"status":"sent","paid_amount":0,"remaining_amount":1250,"paid_at":null}'),
    ('5004','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null}'),
    ('5005','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null}'),
    ('5006','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":"2026-10-15"}'),
    ('5007','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null}'),
    ('5008','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null}'),
    ('5009','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null}'),
    ('5010','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null}'),
    ('K5008','{"status":"paid","paid_amount":1250,"remaining_amount":0,"paid_at":null,"subtotal":-1000,
      "subtotal_sek":-1000,"vat_amount":-250,"vat_amount_sek":-250,"total":-1250,"total_sek":-1250}');
  FOR probe IN SELECT * FROM fixture_record ORDER BY source LOOP
    PERFORM commit_provider_migration_records(j.id,worker,j.attempt,jsonb_build_array(jsonb_build_object(
      'id',(SELECT id FROM migration_job_chunks WHERE job_id=j.id AND source_id=probe.source),
      'party_source_id','cust-1','party',jsonb_build_object('name','Kund AB','org_number','5560000013'),
      'row',base||probe.settlement||jsonb_build_object('invoice_number',probe.source),'items','[]'::jsonb,
      'link',jsonb_build_object('kind','customer','invoiceDate','2026-08-14','totalSek',1250))));
  END LOOP;

  -- Every record found the stored invoice and imported nothing new.
  ASSERT (SELECT count(*) FROM migration_job_chunks c JOIN fixture_invoice f ON f.id=c.target_id
    WHERE c.job_id=j.id AND c.state='imported' AND NOT (c.receipt->>'imported')::boolean)=11,
    'a record did not take its stored invoice';
  ASSERT (SELECT count(*) FROM invoices WHERE company_id=company)=11,'the job inserted an invoice a second time';

  -- 1. Settled at the provider since: paid, nothing left, and no payment date
  -- where the provider gives none.
  ASSERT (SELECT status='paid' AND paid_amount=1250 AND remaining_amount=0 AND paid_at IS NULL
    FROM invoices WHERE id=settled),'an invoice the provider settled since stayed open';
  -- 2. Part paid at the provider, found by its source map: part paid.
  ASSERT (SELECT status='partially_paid' AND paid_amount=500 AND remaining_amount=750 AND paid_at IS NULL
    FROM invoices WHERE id=part_paid),'an invoice part paid at the provider did not take its part payment';
  -- 3. The provider's payment date is kept where it gives one, as the import
  -- stores it on a new row.
  ASSERT (SELECT status='paid' AND paid_amount=1250 AND remaining_amount=0 AND paid_at='2026-10-15'::timestamptz
    FROM invoices WHERE id=dated),'the provider''s payment date was not kept';
  -- 4. Still open at the provider: untouched.
  ASSERT (SELECT status='sent' AND paid_amount=0 AND remaining_amount=1250 FROM invoices WHERE id=still_open),
    'an invoice still open at the provider changed';
  -- 5. Decided here, one condition each: untouched.
  ASSERT (SELECT status='partially_paid' AND paid_amount=400 AND remaining_amount=850 FROM invoices WHERE id=paid_here),
    'an invoice part paid here was settled from the provider';
  ASSERT (SELECT status='sent' AND paid_amount=0 AND remaining_amount=1250 FROM invoices WHERE id=payment_row),
    'an invoice with a payment row here was settled from the provider';
  ASSERT (SELECT status='sent' AND paid_amount=0 AND remaining_amount=950 AND deduction_total=300
    FROM invoices WHERE id=deducted),'an invoice with a deduction applied here was settled from the provider';
  ASSERT (SELECT status='sent' AND paid_amount=0 AND remaining_amount=1250 FROM invoices WHERE id=credited),
    'an invoice a credit note credits here was settled from the provider';
  ASSERT (SELECT status='sent' AND paid_amount=0 AND remaining_amount=0 FROM invoices WHERE id=credit_note),
    'a credit note was settled from the provider';
  ASSERT (SELECT status='sent' AND paid_amount=0 AND remaining_amount=1250 FROM invoices WHERE id=written_off),
    'an invoice reserved as doubtful here was settled from the provider';
  ASSERT (SELECT status='sent' AND paid_amount=0 AND remaining_amount=1250 FROM invoices WHERE id=on_autogiro),
    'an invoice with an autogiro debit sent was settled from the provider';
  -- The receipt of each record that moved a payment state says so, and only those.
  ASSERT (SELECT array_agg(c.source_id ORDER BY c.source_id) FROM migration_job_chunks c
    WHERE c.job_id=j.id AND (c.receipt->>'paymentStateFromProvider')::boolean)=ARRAY['5001','5002','5006'],
    'the receipts do not name the records whose payment state the provider moved';

  -- The header and the registration link stay; nothing is booked or paid here.
  ASSERT (SELECT count(*) FROM invoices i JOIN fixture_invoice f ON f.id=i.id
    WHERE f.label<>'credit_note' AND i.journal_entry_id IS NOT NULL AND i.total=1250 AND i.customer_id=customer
      AND i.invoice_date='2026-08-14')=10,'a stored header or registration link changed';
  ASSERT (SELECT count(*) FROM journal_entries WHERE company_id=company)=entries_before,'a verifikat was written';
  ASSERT (SELECT count(*) FROM invoice_payments WHERE company_id=company)=payments_before,'a payment row was written';
END $$;
ROLLBACK;
