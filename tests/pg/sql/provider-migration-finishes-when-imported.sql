-- When a finished register import stops for a person (migration
-- 20261216162500). Every fixture and mutation is rolled back.
BEGIN;
DO $$
DECLARE
  u uuid:=gen_random_uuid(); company uuid:=gen_random_uuid(); consent uuid:=gen_random_uuid(); worker uuid:=gen_random_uuid();
  j public.migration_jobs; first_job uuid; second_job uuid; noted uuid; missing uuid; n bigint; rec jsonb; note jsonb;
  mismatch constant jsonb:='{"kind":"registration","outcome":"amountMismatch","bookedSek":120,"expectedSek":125}';
BEGIN
  INSERT INTO auth.users(id,email,instance_id) VALUES(u,u||'@test.invalid','00000000-0000-0000-0000-000000000000');
  INSERT INTO companies(id,name,entity_type,created_by) VALUES(company,'Finished import test','aktiebolag',u);
  INSERT INTO company_members(company_id,user_id,role) VALUES(company,u,'owner');
  INSERT INTO provider_consents(id,company_id,name,provider,org_number) VALUES(consent,company,'Finished import test','visma','556000-0000');
  INSERT INTO provider_consent_tokens(consent_id,provider,access_token) VALUES(consent,'visma','not-a-real-token');
  INSERT INTO sie_imports(company_id,user_id,filename,file_hash,sie_type,status)
    VALUES(company,u,'test.se',md5(company::text),4,'completed');
  PERFORM set_config('request.jwt.claims','{"role":"service_role"}',true);
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  SET LOCAL ROLE service_role;

  rec:=jsonb_build_object('party_source_id','12','party',jsonb_build_object('name','Kund AB'),
    'row',jsonb_build_object('invoice_number','R-1','document_type','invoice','invoice_date','2026-01-05','due_date','2026-02-05',
      'currency','SEK','subtotal',100,'subtotal_sek',100,'vat_amount',25,'vat_amount_sek',25,'total',125,'total_sek',125,
      'vat_treatment','standard_25','vat_rate',25,'status','sent'),
    'items','[{"sort_order":1,"description":"Test","quantity":1,"unit_price":100,"line_total":100,"vat_rate":25,"vat_amount":25,"line_type":"product"}]'::jsonb,
    'link',jsonb_build_object('kind','customer','invoiceDate','2026-01-05','totalSek',125,'invoiceNumber','R-1',
      'sourceVoucher',jsonb_build_object('series','B','number',7)));

  -- 1. The only noted record is an invoice that came in, whose verifikat
  -- books another amount: the job ends by itself.
  j:=create_provider_migration_job(company,u,consent,ARRAY['salesInvoices'],NULL);
  j:=claim_provider_migration_job(worker,j.id);
  first_job:=j.id;
  PERFORM save_provider_migration_page(j.id,worker,j.attempt,'salesInvoices',1,
    '[{"source_id":"inv-1","payload":"cipher","payload_hash":"hash"}]',NULL);
  SELECT id INTO noted FROM migration_job_chunks WHERE job_id=j.id AND source_id='inv-1';
  PERFORM commit_provider_migration_records(j.id,worker,j.attempt,jsonb_build_array(rec||jsonb_build_object('id',noted)));
  ASSERT (SELECT state='imported' AND target_id IS NOT NULL FROM migration_job_chunks WHERE id=noted),
    'the fixture invoice was not imported';
  PERFORM advance_provider_migration_job(j.id,worker,j.attempt);
  note:=jsonb_build_object('id',noted,'report',jsonb_build_object('outcome','amountMismatch'),
    'error','MIGRATION_REGISTRATION_REVIEW','review',mismatch);
  PERFORM commit_provider_migration_followup(j.id,worker,j.attempt,jsonb_build_array(note));
  FOR n IN 1..3 LOOP PERFORM advance_provider_migration_job(j.id,worker,j.attempt); END LOOP;
  ASSERT (SELECT phase='completed' AND state='completed' AND worker_id IS NULL AND lease_until IS NULL FROM migration_jobs WHERE id=j.id),
    'a job whose every noted record was imported still waits for a person';
  ASSERT (SELECT review_accepted_at IS NULL AND review_accepted_by IS NULL FROM migration_jobs WHERE id=j.id),
    'a job that ended by itself says somebody accepted it';
  ASSERT (SELECT status=1 FROM provider_consents WHERE id=consent),'the finished job did not settle its connection';
  -- What was noted is still there to look at, with both amounts.
  ASSERT (SELECT state='needs_attention' AND error_code='MIGRATION_REGISTRATION_REVIEW' AND error_phase='link'
      AND (receipt#>>'{review,bookedSek}')::numeric=120 AND (receipt#>>'{review,expectedSek}')::numeric=125
    FROM migration_job_chunks WHERE id=noted),'the finished job dropped what it noted';
  SELECT needs_attention INTO n FROM provider_migration_counts(j.id) WHERE resource='salesInvoices';
  ASSERT n=1,'the finished job no longer counts what it noted';

  -- 2. It does not hold the company: a fetch of other registers starts. Here
  -- one record comes in and is noted, and one does not come in at all.
  j:=create_provider_migration_job(company,u,consent,ARRAY['customers','salesInvoices'],NULL);
  ASSERT j.id<>first_job AND j.state='queued','a job that ended by itself still blocks the next fetch';
  second_job:=j.id;
  j:=claim_provider_migration_job(worker,j.id);
  PERFORM save_provider_migration_page(j.id,worker,j.attempt,'customers',1,
    '[{"source_id":"nameless","payload":"cipher","payload_hash":"hash"}]',NULL);
  PERFORM save_provider_migration_page(j.id,worker,j.attempt,'salesInvoices',1,
    '[{"source_id":"inv-1","payload":"cipher","payload_hash":"hash"}]',NULL);
  SELECT id INTO missing FROM migration_job_chunks WHERE job_id=j.id AND source_id='nameless';
  SELECT id INTO noted FROM migration_job_chunks WHERE job_id=j.id AND source_id='inv-1';
  note:=note||jsonb_build_object('id',noted);
  PERFORM commit_provider_migration_records(j.id,worker,j.attempt,jsonb_build_array(
    jsonb_build_object('id',missing,'row',jsonb_build_object('name',NULL)),rec||jsonb_build_object('id',noted)));
  PERFORM advance_provider_migration_job(j.id,worker,j.attempt);
  PERFORM commit_provider_migration_followup(j.id,worker,j.attempt,jsonb_build_array(note));
  FOR n IN 1..3 LOOP PERFORM advance_provider_migration_job(j.id,worker,j.attempt); END LOOP;
  ASSERT (SELECT state='needs_attention' AND target_id IS NULL FROM migration_job_chunks WHERE id=missing),
    'the fixture customer came in';
  ASSERT (SELECT phase='completed' AND state='needs_attention' FROM migration_jobs WHERE id=second_job),
    'a job with a record that did not come in was finished';

  -- The missing record can still be tried again. Once it comes in the job
  -- ends by itself, with the invoice noted again.
  PERFORM retry_provider_migration_job(second_job,company,u);
  ASSERT (SELECT state='pending' FROM migration_job_chunks WHERE id=missing),'the missing record was not tried again';
  j:=claim_provider_migration_job(worker,second_job);
  PERFORM commit_provider_migration_records(j.id,worker,j.attempt,jsonb_build_array(
    jsonb_build_object('id',missing,'row',jsonb_build_object('name','Named since','customer_type','swedish_business'))));
  PERFORM advance_provider_migration_job(j.id,worker,j.attempt);
  PERFORM commit_provider_migration_followup(j.id,worker,j.attempt,jsonb_build_array(note));
  FOR n IN 1..3 LOOP PERFORM advance_provider_migration_job(j.id,worker,j.attempt); END LOOP;
  ASSERT (SELECT state='done' AND target_id IS NOT NULL FROM migration_job_chunks WHERE id=missing),
    'the named customer did not come in';
  ASSERT (SELECT state='needs_attention' FROM migration_job_chunks WHERE id=noted),'the invoice lost its note';
  ASSERT (SELECT state='completed' FROM migration_jobs WHERE id=second_job),
    'the job still waits after its missing record came in';

  ASSERT NOT EXISTS(SELECT 1 FROM journal_entries WHERE company_id=company),'finishing a job wrote a journal entry';
  ASSERT NOT has_function_privilege('authenticated','public.advance_provider_migration_job(uuid,uuid,integer)','EXECUTE')
    AND NOT has_function_privilege('anon','public.advance_provider_migration_job(uuid,uuid,integer)','EXECUTE'),
    'a client can advance a job';
  ASSERT (SELECT NOT prosecdef AND proconfig @> ARRAY['search_path=public'] FROM pg_proc
    WHERE oid='public.advance_provider_migration_job(uuid,uuid,integer)'::regprocedure),
    'the function runs with other rights or another search_path than before';
  RESET ROLE;
END $$;
SELECT 'provider migration finish assertions passed' AS result;
ROLLBACK;
