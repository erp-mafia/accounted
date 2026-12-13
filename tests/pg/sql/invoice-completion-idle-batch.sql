-- Run inside a transaction and roll back. All identities are synthetic.
-- 20261213232742: enqueue marks at most 500 idle companies a call (and stops
-- after 4 seconds, which these cheap companies do not reach), the oldest due
-- first, and passes over companies with work without counting them; repeated
-- calls mark the rest; each mark lasts 12 to 24 hours, so marks made together
-- do not expire together, and never past the company's first entry falling
-- due.
DO $$
DECLARE
  u uuid:=gen_random_uuid(); co uuid; consent uuid; customer uuid; invoice uuid; i integer; n integer;
  busy uuid[]:='{}'; idle uuid[]:='{}'; soon uuid; due_soon timestamptz;
  first_marks jsonb; t0 timestamptz;
BEGIN
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  PERFORM set_config('request.jwt.claims','{"role":"service_role"}',true);
  INSERT INTO auth.users(id,email,instance_id) VALUES(u,'completion-idle-batch-'||u||'@test.invalid','00000000-0000-0000-0000-000000000000');

  -- 522 queued companies, all due, in a fixed order ahead of anything else in
  -- the queue: the first two have an invoice without rows (work for the
  -- claim), the other 520 have nothing to do. More idle companies than one
  -- call marks.
  FOR i IN 1..522 LOOP
    co:=gen_random_uuid(); consent:=gen_random_uuid();
    INSERT INTO companies(id,name,entity_type,created_by) VALUES(co,'Synthetic idle batch '||i,'aktiebolag',u);
    INSERT INTO company_members(company_id,user_id,role) VALUES(co,u,'owner');
    INSERT INTO provider_consents(id,company_id,name,status,provider,org_number)
      VALUES(consent,co,'Synthetic consent',1,'fortnox','synthetic-idle-batch-'||i);
    INSERT INTO provider_consent_tokens(consent_id,provider,access_token) VALUES(consent,'fortnox','synthetic-token');
    INSERT INTO invoice_completion_work(company_id,user_id,consent_id,provider,account_key,next_page,next_attempt_at)
      VALUES(co,u,consent,'fortnox','synthetic-idle-batch-'||i,1,'2000-01-01'::timestamptz+i*interval '1 minute');
    IF i<=2 THEN
      customer:=gen_random_uuid();
      INSERT INTO customers(id,user_id,company_id,name,customer_type) VALUES(customer,u,co,'Synthetic customer','swedish_business');
      INSERT INTO invoices(user_id,company_id,customer_id,invoice_number,document_type,invoice_date,due_date,
        currency,subtotal,vat_amount,total,vat_treatment,vat_rate,status)
      VALUES(u,co,customer,'idle-batch-busy','invoice','2026-09-01','2026-10-01','SEK',1250,0,1250,'standard_25',25,'sent');
      busy:=busy||co;
    ELSE
      idle:=idle||co;
    END IF;
  END LOOP;

  -- The first idle company has an invoice without rows that is not due for
  -- two hours: idle now, and its mark ends when that entry falls due.
  soon:=idle[1]; customer:=gen_random_uuid(); invoice:=gen_random_uuid(); due_soon:=clock_timestamp()+interval '2 hours';
  INSERT INTO customers(id,user_id,company_id,name,customer_type) VALUES(customer,u,soon,'Synthetic customer','swedish_business');
  INSERT INTO invoices(id,user_id,company_id,customer_id,invoice_number,document_type,invoice_date,due_date,
    currency,subtotal,vat_amount,total,vat_treatment,vat_rate,status)
  VALUES(invoice,u,soon,customer,'idle-batch-soon','invoice','2026-09-01','2026-10-01','SEK',1250,0,1250,'standard_25',25,'sent');
  INSERT INTO invoice_completion_entries(company_id,invoice_id,next_attempt_at,outcome,attempts)
    VALUES(soon,invoice,due_soon,'provider_empty',1);

  SET LOCAL ROLE service_role;
  t0:=clock_timestamp();
  PERFORM enqueue_invoice_completion_work();

  -- 500 marks take well under a second; a runner slow enough to reach the
  -- 4 second bound first may mark fewer, never more.
  SELECT count(*) INTO n FROM invoice_completion_work WHERE company_id=ANY(idle) AND idle_until>clock_timestamp();
  ASSERT n=500 OR (n BETWEEN 1 AND 499 AND clock_timestamp()-t0>=interval '4 seconds'),
    'one call marks 500 idle companies, not all that are due (marked '||n||')';
  ASSERT (SELECT max(next_attempt_at) FILTER (WHERE idle_until IS NOT NULL)<min(next_attempt_at) FILTER (WHERE idle_until IS NULL)
      FROM invoice_completion_work WHERE company_id=ANY(idle)),
    'the oldest due are marked first';
  ASSERT (SELECT bool_and(idle_until IS NULL) FROM invoice_completion_work WHERE company_id=ANY(busy)),
    'a company with work is passed over, not marked';
  ASSERT (SELECT idle_until<=due_soon FROM invoice_completion_work WHERE company_id=soon),
    'a mark never outlasts the company''s first entry falling due';
  ASSERT (SELECT bool_and(idle_until>=now()+interval '12 hours' AND idle_until<=clock_timestamp()+interval '24 hours')
      FROM invoice_completion_work WHERE company_id=ANY(idle) AND company_id<>soon AND idle_until IS NOT NULL),
    'every other mark lasts 12 to 24 hours';
  ASSERT (SELECT max(idle_until)-min(idle_until)>interval '6 hours'
      FROM invoice_completion_work WHERE company_id=ANY(idle) AND company_id<>soon AND idle_until IS NOT NULL),
    'marks made in one call are spread, so they do not expire together';

  SELECT jsonb_object_agg(company_id,idle_until) INTO first_marks
    FROM invoice_completion_work WHERE company_id=ANY(idle) AND idle_until IS NOT NULL;
  FOR i IN 1..5 LOOP
    EXIT WHEN NOT EXISTS (SELECT 1 FROM invoice_completion_work WHERE company_id=ANY(idle)
      AND (idle_until IS NULL OR idle_until<=clock_timestamp()));
    PERFORM enqueue_invoice_completion_work();
  END LOOP;
  ASSERT (SELECT bool_and(idle_until>clock_timestamp()) FROM invoice_completion_work WHERE company_id=ANY(idle)),
    'repeated calls mark the rest';
  ASSERT (SELECT bool_and(idle_until=(first_marks->>company_id::text)::timestamptz)
      FROM invoice_completion_work WHERE first_marks ? company_id::text),
    'a mark still running is left as it is';
  ASSERT (SELECT bool_and(idle_until IS NULL AND next_attempt_at<=clock_timestamp()) FROM invoice_completion_work WHERE company_id=ANY(busy)),
    'the companies with work stay due and unmarked for the claim';
END $$;
