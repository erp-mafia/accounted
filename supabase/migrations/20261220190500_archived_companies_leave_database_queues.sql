-- The document and invoice row queues leave archived companies out.
--
-- Deleting a company archives it: companies.archived_at is set and its rows
-- stay. The scheduled jobs leave such a company out of their work lists
-- (src/lib/company/live-company.ts). These six functions choose the work list
-- inside the database, where that filter does not reach, and did not ask:
-- an archived company's documents were still read, typed and extracted, AI
-- calls included, and its imported invoices still fetched from the provider.
--
-- Now a live company means the same here as there, archived_at IS NULL. The
-- filter is in the query, so archived rows never fill a limited batch.
-- Nothing is marked, ended or deleted: a company taken back from the archive
-- is in the next run with the rows and the place in the queue it had.
--
-- Bodies from the newest definitions, with only that filter added:
--   document_retry_candidates            20261112152731
--   document_backfill_candidates         20261126010000
--   claim_document_jobs                  20261123093100
--   enqueue_missing_document_extractions 20260914200000
--   enqueue_invoice_completion_work      20261213232742
--   claim_invoice_completion_work        20261028042247
-- Signatures, results, security mode, search_path, timeouts, owner and grants
-- are unchanged (CREATE OR REPLACE keeps the last two), so code from before
-- this migration calls them as it did.
--
-- Left as they are: claim_document_job_for and enqueue_document_job, which
-- answer a person at work in a company, and fail_abandoned_document_jobs,
-- which cleans up after a worker that died.
--
-- pg-test: tests/pg/archived-company-queues.pg.test.ts

CREATE OR REPLACE FUNCTION public.document_retry_candidates(p_reasons text[], p_limit int)
RETURNS TABLE (
  id uuid,
  company_id uuid,
  storage_path text,
  mime_type text,
  created_at timestamptz,
  journal_entry_id uuid,
  journal_entry_line_id uuid,
  doc_type text,
  pages_read_at timestamptz,
  read_error text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT d.id, d.company_id, d.storage_path, d.mime_type, d.created_at,
         d.journal_entry_id, d.journal_entry_line_id, d.doc_type, d.pages_read_at, d.read_error
  FROM public.document_attachments d
  WHERE d.read_error = ANY (p_reasons)
    -- enforce_period_lock_documents would refuse the stamp.
    AND NOT EXISTS (
      SELECT 1
      FROM public.journal_entries je
      JOIN public.fiscal_periods fp ON fp.id = je.fiscal_period_id
      WHERE je.id = d.journal_entry_id
        AND (fp.is_closed OR fp.locked_at IS NOT NULL)
    )
    -- block_migration_reset_source_mutation would refuse the stamp.
    AND NOT EXISTS (
      SELECT 1 FROM public.company_migration_resets r WHERE r.source_company_id = d.company_id
    )
    -- An archived (deleted) company's documents wait, unread, until it is taken back.
    AND d.company_id NOT IN (SELECT c.id FROM public.companies c WHERE c.archived_at IS NOT NULL)
    -- The job queue is reading it, or still going to, and has acted within the hour.
    AND NOT EXISTS (
      SELECT 1
      FROM public.document_jobs j
      WHERE j.document_id = d.id
        AND j.kind = 'read'
        AND (
          (j.status = 'running' AND j.locked_at > now() - interval '1 hour')
          OR (j.status IN ('queued', 'failed') AND j.attempts < j.max_attempts AND j.run_after > now() - interval '1 hour')
        )
    )
    -- Its last reading got no answer: not before the wait is over.
    AND (d.read_retry_after IS NULL OR d.read_retry_after <= now())
  ORDER BY d.pages_read_at ASC
  LIMIT greatest(0, least(coalesce(p_limit, 0), 500))
$$;

CREATE OR REPLACE FUNCTION public.document_backfill_candidates(p_limit int)
RETURNS TABLE (
  id uuid,
  company_id uuid,
  storage_path text,
  mime_type text,
  created_at timestamptz,
  journal_entry_id uuid,
  journal_entry_line_id uuid,
  doc_type text,
  pages_read_at timestamptz,
  read_error text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT d.id, d.company_id, d.storage_path, d.mime_type, d.created_at,
         d.journal_entry_id, d.journal_entry_line_id, d.doc_type, d.pages_read_at, d.read_error
  FROM public.document_attachments d
  -- The batch the walk picked, read from the table by primary key. An array, not a join: the planner cannot turn
  -- it into a scan of the whole table, whatever it guesses the batch's size to be.
  WHERE d.id = ANY (ARRAY(
    -- The walk tests only columns idx_document_attachments_backfill_walk holds, so it reads that index, not the table.
    SELECT w.id
    FROM public.document_attachments w
    -- The document's own company's voucher, from idx_journal_entries_company_id_id_period: at most one.
    LEFT JOIN public.journal_entries je ON je.company_id = w.company_id AND je.id = w.journal_entry_id
    WHERE w.pages_read_at IS NULL
      -- A structured archive (a bank response, an XML payload) is the record itself and is never read.
      AND (w.mime_type IS NULL OR w.mime_type NOT IN ('application/xml', 'text/xml', 'application/json'))
      -- block_migration_reset_source_mutation would refuse the stamp. One set per call.
      AND w.company_id NOT IN (SELECT r.source_company_id FROM public.company_migration_resets r)
      -- An archived (deleted) company's documents wait, unread, until it is taken back. One set per call.
      AND w.company_id NOT IN (SELECT c.id FROM public.companies c WHERE c.archived_at IS NOT NULL)
      -- The job queue is reading it, or still going to, and has acted within the hour. One set per call.
      -- The classify backfill holds the same rule in lib/documents/jobs/hold.ts.
      AND w.id NOT IN (
        SELECT j.document_id
        FROM public.document_jobs j
        WHERE j.kind = 'read'
          AND (
            (j.status = 'running' AND j.locked_at > now() - interval '1 hour')
            OR (j.status IN ('queued', 'failed') AND j.attempts < j.max_attempts AND j.run_after > now() - interval '1 hour')
          )
      )
      -- Its last reading got no answer: not before the wait is over.
      AND (w.read_retry_after IS NULL OR w.read_retry_after <= now())
      -- enforce_period_lock_documents would refuse the stamp: the voucher's period is closed or locked. Its period
      -- is tested against one set per call. No voucher, or a voucher on an open period, is NULL or false here.
      AND NOT coalesce(
        coalesce(
          je.fiscal_period_id,
          -- Nothing ties a document to its own company's voucher: another company's is read by primary key.
          (SELECT o.fiscal_period_id FROM public.journal_entries o WHERE o.id = w.journal_entry_id)
        ) IN (SELECT fp.id FROM public.fiscal_periods fp WHERE fp.is_closed OR fp.locked_at IS NOT NULL),
        false
      )
    ORDER BY w.created_at DESC
    LIMIT greatest(0, least(coalesce(p_limit, 0), 500))
  ))
  ORDER BY d.created_at DESC
$$;

CREATE OR REPLACE FUNCTION public.claim_document_jobs(
  p_batch_size int,
  p_worker     text,
  p_now        timestamptz DEFAULT now()
)
RETURNS TABLE (
  id          uuid,
  company_id  uuid,
  document_id uuid,
  kind        text,
  attempts    int
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claimed int := 0;
  v_round   int;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size <= 0 OR p_batch_size > 500 THEN
    RAISE EXCEPTION 'p_batch_size must be in (0, 500]; got %', p_batch_size
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Rounds: each takes at most one job of each company, the companies in a
  -- random order, until the batch is full or a round finds nothing.
  LOOP
    RETURN QUERY
    WITH RECURSIVE heads AS (
      -- Each company's longest-due job, company after company in id order:
      -- one short range scan of idx_document_jobs_open_by_company each, which
      -- stops at the company's first due job.
      (SELECT j.company_id, j.id
         FROM public.document_jobs j
        WHERE j.status <> 'done' AND j.attempts < j.max_attempts
          AND j.run_after <= p_now
          AND (
            j.status IN ('queued', 'failed')
            -- a worker that died mid-job: take it over after ten minutes
            OR (j.status = 'running' AND j.locked_at < p_now - interval '10 minutes')
          )
        ORDER BY j.company_id, j.run_after, j.created_at
        LIMIT 1)
      UNION ALL
      SELECT n.company_id, n.id
        FROM heads h
       CROSS JOIN LATERAL (
         SELECT j.company_id, j.id
           FROM public.document_jobs j
          WHERE j.status <> 'done' AND j.attempts < j.max_attempts
            AND j.company_id > h.company_id
            AND j.run_after <= p_now
            AND (
              j.status IN ('queued', 'failed')
              OR (j.status = 'running' AND j.locked_at < p_now - interval '10 minutes')
            )
          ORDER BY j.company_id, j.run_after, j.created_at
          LIMIT 1
       ) n
    ),
    due AS (
      -- The due test again on the locked row: a job another worker claimed
      -- and committed after this statement began is re-read under the lock
      -- and dropped, never claimed twice.
      SELECT j.id
        FROM heads h
        JOIN public.document_jobs j ON j.id = h.id
       WHERE j.attempts < j.max_attempts
         AND j.run_after <= p_now
         AND (
           j.status IN ('queued', 'failed')
           OR (j.status = 'running' AND j.locked_at < p_now - interval '10 minutes')
         )
         -- An archived (deleted) company's jobs stay queued until it is
         -- taken back. Tested on each company's head, not in the walk: the
         -- walk would read past every job such a company has.
         AND EXISTS (SELECT 1 FROM public.companies c WHERE c.id = j.company_id AND c.archived_at IS NULL)
       ORDER BY random()
       LIMIT p_batch_size - v_claimed
         FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE public.document_jobs j
       SET status = 'running', locked_at = p_now, locked_by = p_worker, attempts = j.attempts + 1
      FROM due
     WHERE j.id = due.id
    RETURNING j.id, j.company_id, j.document_id, j.kind, j.attempts;

    GET DIAGNOSTICS v_round = ROW_COUNT;
    v_claimed := v_claimed + v_round;
    EXIT WHEN v_round = 0 OR v_claimed >= p_batch_size;
  END LOOP;

  -- Nothing claimed while jobs are due: every company's next job was being
  -- claimed by another worker at this moment. The oldest due job of anyone,
  -- as before, rather than an empty answer, which the worker reads as an
  -- empty queue and ends its run on.
  IF v_claimed = 0 THEN
    RETURN QUERY
    WITH due AS (
      SELECT j.id
        FROM public.document_jobs j
       WHERE j.attempts < j.max_attempts
         AND j.run_after <= p_now
         AND (
           j.status IN ('queued', 'failed')
           OR (j.status = 'running' AND j.locked_at < p_now - interval '10 minutes')
         )
         AND EXISTS (SELECT 1 FROM public.companies c WHERE c.id = j.company_id AND c.archived_at IS NULL)
       ORDER BY j.run_after ASC, j.created_at ASC
       LIMIT p_batch_size
         FOR UPDATE SKIP LOCKED
    )
    UPDATE public.document_jobs j
       SET status = 'running', locked_at = p_now, locked_by = p_worker, attempts = j.attempts + 1
      FROM due
     WHERE j.id = due.id
    RETURNING j.id, j.company_id, j.document_id, j.kind, j.attempts;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.enqueue_missing_document_extractions(p_company_ids uuid[], p_limit int)
RETURNS int
LANGUAGE sql
SECURITY INVOKER
SET search_path = public
AS $$
  WITH missing AS (
    SELECT d.id, d.company_id
    FROM public.document_attachments d
    WHERE d.fields_extracted_at IS NULL
      AND d.doc_type IS NOT NULL
      AND d.admission_state = 'admitted'
      AND d.page_count > 0
      AND d.company_id IS NOT NULL
      -- Nothing is queued for an archived (deleted) company.
      AND d.company_id NOT IN (SELECT c.id FROM public.companies c WHERE c.archived_at IS NOT NULL)
      AND (p_company_ids IS NULL OR d.company_id = ANY (p_company_ids))
      AND NOT EXISTS (SELECT 1 FROM public.document_jobs j WHERE j.document_id = d.id AND j.kind = 'extract')
    ORDER BY d.created_at DESC
    LIMIT p_limit
  ), queued AS (
    INSERT INTO public.document_jobs (company_id, document_id, kind)
    SELECT company_id, id, 'extract' FROM missing
    ON CONFLICT (document_id, kind) DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::int FROM queued;
$$;

CREATE OR REPLACE FUNCTION public.enqueue_invoice_completion_work() RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public SET statement_timeout='8s' SET lock_timeout='1s' AS $$
DECLARE n integer; queued record; marked integer:=0; started timestamptz:=clock_timestamp();
BEGIN
  INSERT INTO invoice_completion_work(company_id,user_id,consent_id,provider,account_key,next_page)
  SELECT DISTINCT ON (c.company_id) c.company_id,co.created_by,c.id,c.provider,
    COALESCE(NULLIF(regexp_replace(c.org_number,'[^[:alnum:]]','','g'),''),NULLIF(t.provider_company_id,''),c.id::text),1
  FROM provider_consents c JOIN provider_consent_tokens t ON t.consent_id=c.id JOIN companies co ON co.id=c.company_id
  WHERE c.status=1 AND c.provider IS NOT NULL AND co.archived_at IS NULL
    AND (t.token_expires_at IS NULL OR t.token_expires_at>now()-interval '45 days')
    AND NOT EXISTS (SELECT 1 FROM invoice_completion_work w WHERE w.company_id=c.company_id)
  ORDER BY c.company_id,c.created_at DESC,c.id LIMIT 500
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n=ROW_COUNT;
  -- Mark idle the due companies with no candidate at all: no invoice without
  -- rows that has no entry or a due one (the claim's own predicate, word for
  -- word). For 12 to 24 hours, spread so that marks made together do not
  -- expire together, and never past the company's earliest entry falling
  -- due. An invoice created in the meantime wakes the company in the claim
  -- at once. next_attempt_at stays as it is, so the queue order does too.
  -- Rows held by a live worker, or locked by a claim, are left alone. The
  -- oldest due first, at most 500 marks and 4 seconds a call; a company with
  -- a candidate is passed over, not counted and not locked.
  FOR queued IN
    SELECT q.company_id FROM invoice_completion_work q
    WHERE q.next_attempt_at<=clock_timestamp()
      AND (q.idle_until IS NULL OR q.idle_until<=clock_timestamp())
      AND (q.lease_until IS NULL OR q.lease_until<clock_timestamp())
      -- An archived (deleted) company keeps its place, unmarked.
      AND q.company_id NOT IN (SELECT co.id FROM companies co WHERE co.archived_at IS NOT NULL)
    ORDER BY q.next_attempt_at,q.company_id
  LOOP
    EXIT WHEN marked>=500 OR clock_timestamp()>=started+interval '4 seconds';
    CONTINUE WHEN EXISTS (SELECT 1 FROM invoices i LEFT JOIN invoice_completion_entries e
      ON e.company_id=i.company_id AND e.invoice_id=i.id
      WHERE i.company_id=queued.company_id AND i.document_type='invoice' AND (i.status<>'draft' OR i.total<>0)
        AND NOT EXISTS (SELECT 1 FROM invoice_items ii WHERE ii.invoice_id=i.id)
        AND (e.next_attempt_at IS NULL OR e.next_attempt_at<=clock_timestamp()));
    UPDATE invoice_completion_work w
      SET idle_until=LEAST(clock_timestamp()+interval '12 hours'+random()*interval '12 hours',
          -- Any entry of the company that falls due later: a superset of the
          -- invoices that can, so the mark never outlasts its first due one.
          COALESCE((SELECT min(e.next_attempt_at) FROM invoice_completion_entries e
            WHERE e.company_id=w.company_id AND e.next_attempt_at>clock_timestamp()),'infinity'::timestamptz)),
        idle_since=now()-interval '15 minutes'
      WHERE w.company_id=queued.company_id
        -- Still due, unmarked and not leased, and not locked by a claim.
        AND w.company_id IN (SELECT q.company_id FROM invoice_completion_work q
          WHERE q.company_id=queued.company_id AND q.next_attempt_at<=clock_timestamp()
            AND (q.idle_until IS NULL OR q.idle_until<=clock_timestamp())
            AND (q.lease_until IS NULL OR q.lease_until<clock_timestamp())
          FOR UPDATE SKIP LOCKED);
    IF FOUND THEN marked:=marked+1; END IF;
  END LOOP;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION public.claim_invoice_completion_work(p_worker_id uuid,p_exclude uuid[] DEFAULT '{}')
RETURNS public.invoice_completion_work LANGUAGE plpgsql SECURITY INVOKER
SET search_path=public SET statement_timeout='8s' SET lock_timeout='1s' AS $$
DECLARE w invoice_completion_work; consent record; changed boolean;
BEGIN
  SELECT q.* INTO w FROM invoice_completion_work q
  CROSS JOIN LATERAL (
    SELECT c.id,c.provider,t.credential_revision,
      COALESCE(NULLIF(regexp_replace(c.org_number,'[^[:alnum:]]','','g'),''),NULLIF(t.provider_company_id,''),c.id::text) account_key
    FROM provider_consents c JOIN provider_consent_tokens t ON t.consent_id=c.id
    WHERE c.company_id=q.company_id AND c.status=1 AND c.provider IS NOT NULL
      AND (t.token_expires_at IS NULL OR t.token_expires_at>now()-interval '45 days')
    ORDER BY c.created_at DESC,c.id LIMIT 1
  ) selected
  WHERE q.company_id<>ALL(p_exclude) AND q.next_attempt_at<=clock_timestamp()
    -- An archived (deleted) company keeps its place and is never claimed.
    AND q.company_id NOT IN (SELECT co.id FROM companies co WHERE co.archived_at IS NOT NULL)
    AND (q.block_reason IS NULL OR q.consent_id IS DISTINCT FROM selected.id
      OR q.provider<>selected.provider OR q.account_key<>selected.account_key
      OR (q.block_reason='PROVIDER_AUTH_EXPIRED' AND q.blocked_revision IS DISTINCT FROM selected.credential_revision))
    AND (q.lease_until IS NULL OR q.lease_until<clock_timestamp())
    AND EXISTS (SELECT 1 FROM provider_consents c JOIN provider_consent_tokens t ON t.consent_id=c.id
      WHERE c.company_id=q.company_id AND c.status=1 AND c.provider IS NOT NULL
        AND (t.token_expires_at IS NULL OR t.token_expires_at>now()-interval '45 days'))
    -- An idle company (enqueue found no candidate) is asked only about the
    -- invoices created since it went idle: the same predicate over a few rows
    -- instead of all of them. CASE fixes the order: the full anti-join never
    -- runs for an idle company.
    AND CASE WHEN q.idle_until>clock_timestamp() THEN EXISTS (SELECT 1 FROM invoices i LEFT JOIN invoice_completion_entries e
      ON e.company_id=i.company_id AND e.invoice_id=i.id
      WHERE i.company_id=q.company_id AND i.created_at>=q.idle_since
        AND i.document_type='invoice' AND (i.status<>'draft' OR i.total<>0)
        AND NOT EXISTS (SELECT 1 FROM invoice_items ii WHERE ii.invoice_id=i.id)
        AND (e.next_attempt_at IS NULL OR e.next_attempt_at<=clock_timestamp()))
    ELSE EXISTS (SELECT 1 FROM invoices i LEFT JOIN invoice_completion_entries e
      ON e.company_id=i.company_id AND e.invoice_id=i.id
      WHERE i.company_id=q.company_id AND i.document_type='invoice' AND (i.status<>'draft' OR i.total<>0)
        AND NOT EXISTS (SELECT 1 FROM invoice_items ii WHERE ii.invoice_id=i.id)
        AND (e.next_attempt_at IS NULL OR e.next_attempt_at<=clock_timestamp())) END
  ORDER BY q.next_attempt_at,q.updated_at,q.company_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT c.id,co.created_by AS user_id,c.provider,
    COALESCE(NULLIF(regexp_replace(c.org_number,'[^[:alnum:]]','','g'),''),NULLIF(t.provider_company_id,''),c.id::text) account_key
    INTO STRICT consent FROM provider_consents c JOIN provider_consent_tokens t ON t.consent_id=c.id JOIN companies co ON co.id=c.company_id
    WHERE c.company_id=w.company_id AND c.status=1 AND c.provider IS NOT NULL
      AND (t.token_expires_at IS NULL OR t.token_expires_at>now()-interval '45 days')
    ORDER BY c.created_at DESC,c.id LIMIT 1;
  changed:=w.provider<>consent.provider OR w.account_key<>consent.account_key;
  IF changed OR (w.next_page IS NULL AND w.scanned_at<now()-interval '1 day') THEN
    w.scan_id:=gen_random_uuid(); w.next_page:=1; w.part:='invoices'; w.scanned_at:=NULL;
  END IF;
  IF changed THEN
    UPDATE invoice_completion_entries SET next_attempt_at=now(),attempts=0 WHERE company_id=w.company_id;
  END IF;
  UPDATE invoice_completion_work SET consent_id=consent.id,user_id=consent.user_id,provider=consent.provider,account_key=consent.account_key,
    scan_id=w.scan_id,next_page=w.next_page,part=w.part,scanned_at=w.scanned_at,
    block_reason=NULL,blocked_revision=NULL,blocked_at=NULL,block_id=NULL,idle_until=NULL,idle_since=NULL,
    worker_id=p_worker_id,lease_until=clock_timestamp()+interval '3 minutes'
    WHERE company_id=w.company_id RETURNING * INTO w;
  RETURN w;
END $$;

NOTIFY pgrst, 'reload schema';
