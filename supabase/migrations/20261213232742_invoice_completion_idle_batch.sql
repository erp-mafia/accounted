-- Invoice row completion marks idle companies in batches, and the marks no
-- longer expire together.
--
-- What happened. enqueue_invoice_completion_work (20261028042247), which the
-- hourly pass calls once before it claims, marked idle in ONE statement every
-- due company with no candidate, each for exactly 24 hours (or until its
-- first entry falls due). Companies marked in the same run therefore expired
-- in the same run a day later, and that run had to test all of them at once:
-- for each one an anti-join over all of its invoices against invoice_items.
-- When that statement grew past the 8 s statement timeout it rolled back,
-- nothing was marked, the next run met the same companies plus the ones that
-- had expired since, and it rolled back again, every hour. No company was
-- claimed while it did: the pass stops at its first step.
--
-- What changes, and nothing else:
--
-- 1. At most 100 companies are marked per call, the oldest due first
--    (next_attempt_at, then company_id). One company's test costs in
--    proportion to its invoices; the heaviest 100 in a row in this order,
--    measured on production with EXPLAIN, take a fraction of the 8 s, and
--    100 a run leaves room above what expires in an hour once the marks are
--    spread (2.). A company with a candidate is passed over and not
--    counted; as before it is never marked, so the claim takes it. That
--    is why the bound is on the companies marked and not on the companies
--    tested: a company the claim cannot take (its consent no longer usable,
--    or blocked) keeps its candidate and the oldest next_attempt_at forever,
--    and a LIMIT on the companies tested would fill with them. A loop rather
--    than a LIMIT inside the UPDATE: whether that LIMIT ends the scan early
--    is the planner's choice (a full sort tests every company first); the
--    loop stops after the 100th mark whatever the plan.
-- 2. A mark lasts 12 to 24 hours, spread at random, instead of exactly 24:
--    companies marked in one call expire over twelve hours, not in one run.
--    LEAST with the company's first entry falling due stays, so a mark
--    never outlasts it; the longest a mark can hold back an entry re-armed
--    by hand, or an older invoice whose rows were deleted, is still 24 hours.
--
-- Unchanged: the INSERT of new companies, the candidate predicate (the
-- claim's own, word for word), idle_since, the rows left alone (a live lease,
-- or locked by a claim), next_attempt_at (the queue order), the signature and
-- the return value (the number of companies queued), the grants (CREATE OR
-- REPLACE keeps them). Body restated from 20261028042247, the installed
-- definition.
--
-- pg-test: tests/pg/invoice-completion-idle-batch.pg.test.ts

CREATE OR REPLACE FUNCTION public.enqueue_invoice_completion_work() RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public SET statement_timeout='8s' SET lock_timeout='1s' AS $$
DECLARE n integer; queued record; marked integer:=0;
BEGIN
  INSERT INTO invoice_completion_work(company_id,user_id,consent_id,provider,account_key,next_page)
  SELECT DISTINCT ON (c.company_id) c.company_id,co.created_by,c.id,c.provider,
    COALESCE(NULLIF(regexp_replace(c.org_number,'[^[:alnum:]]','','g'),''),NULLIF(t.provider_company_id,''),c.id::text),1
  FROM provider_consents c JOIN provider_consent_tokens t ON t.consent_id=c.id JOIN companies co ON co.id=c.company_id
  WHERE c.status=1 AND c.provider IS NOT NULL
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
  -- Rows held by a live worker, or locked by a claim, are left alone. At most
  -- 100 marks a call, the oldest due first; a company with a candidate is
  -- passed over and not counted.
  FOR queued IN
    SELECT q.company_id FROM invoice_completion_work q
    WHERE q.next_attempt_at<=clock_timestamp()
      AND (q.idle_until IS NULL OR q.idle_until<=clock_timestamp())
      AND (q.lease_until IS NULL OR q.lease_until<clock_timestamp())
    ORDER BY q.next_attempt_at,q.company_id
    FOR UPDATE OF q SKIP LOCKED
  LOOP
    UPDATE invoice_completion_work w
      SET idle_until=LEAST(clock_timestamp()+interval '12 hours'+random()*interval '12 hours',
          -- Any entry of the company that falls due later: a superset of the
          -- invoices that can, so the mark never outlasts its first due one.
          COALESCE((SELECT min(e.next_attempt_at) FROM invoice_completion_entries e
            WHERE e.company_id=w.company_id AND e.next_attempt_at>clock_timestamp()),'infinity'::timestamptz)),
        idle_since=now()-interval '15 minutes'
      WHERE w.company_id=queued.company_id
        AND NOT EXISTS (SELECT 1 FROM invoices i LEFT JOIN invoice_completion_entries e
          ON e.company_id=i.company_id AND e.invoice_id=i.id
          WHERE i.company_id=w.company_id AND i.document_type='invoice' AND (i.status<>'draft' OR i.total<>0)
            AND NOT EXISTS (SELECT 1 FROM invoice_items ii WHERE ii.invoice_id=i.id)
            AND (e.next_attempt_at IS NULL OR e.next_attempt_at<=clock_timestamp()));
    IF FOUND THEN
      marked:=marked+1;
      EXIT WHEN marked>=100;
    END IF;
  END LOOP;
  RETURN n;
END $$;

NOTIFY pgrst,'reload schema';
