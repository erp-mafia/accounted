-- next_documents_for_integrity_check: the batch is read from an index, not
-- from the whole table (2026-12-04).
--
-- pg-test: tests/pg/document-integrity-checks.pg.test.ts
--
-- The nightly document verify cron (app/api/documents/verify/cron) asks this
-- function for its batch. The body 20260901130000 shipped ordered every
-- current document by its newest check: a sequential scan of
-- document_attachments, one probe per document into
-- document_integrity_checks, and a sort of all of them, to return 200. Its
-- cost grew with every document stored until the call passed the 8 s
-- statement timeout and the cron answered 503 without checking anything that
-- night. No check and no ledger row changes; only how the queue is read.
--
-- The answer is unchanged: never-checked documents first, oldest created
-- first, then the least recently checked, oldest created first among equal
-- checks; only current versions; the same limit and clamp. It is read in two
-- steps, the second only when the first does not fill the batch:
--
-- 1. The never-checked documents, walked in created_at order on
--    idx_document_attachments_integrity_queue (20261204070000) with a probe
--    for a check row per document, stopping at the batch. The walk reads that
--    index alone (it holds id and created_at), and only the batch is read from
--    the table, by primary key. It passes the documents already checked at the
--    head of the order (the queue drains oldest first) and then reads one
--    batch, so it grows with the checks made, not with the documents stored.
-- 2. The least recently checked documents, as the shipped body read them:
--    each current document's newest check, one probe of
--    document_integrity_checks (document_id, checked_at DESC) per document.
--    That reads every current document, but only once the never-checked ones
--    no longer fill a batch, and it does not grow with the check history.
--
-- PL/pgSQL so the second step runs only when the first came up short, and so
-- the two steps answer in that order.
--
-- SECURITY INVOKER and the grants are as before: the cron calls it with the
-- service role, which bypasses RLS, and nothing else may enumerate every
-- tenant's documents.

CREATE OR REPLACE FUNCTION public.next_documents_for_integrity_check(
  p_limit integer DEFAULT 200
)
RETURNS TABLE (
  id              uuid,
  user_id         uuid,
  company_id      uuid,
  storage_path    text,
  sha256_hash     text,
  file_name       text,
  last_checked_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
-- Planned for the batch it is asked for. A cached generic plan does not know
-- the limit, prices the batch at a tenth of the table, and then reads the
-- whole table to fetch it.
SET plan_cache_mode TO force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
  v_found integer;
BEGIN
  -- 1. Never checked, oldest created first: ordered by the UTC creation time,
  --    which orders exactly as created_at and is the index's key. The walk
  --    reads the index alone; only the batch is read from the table, by
  --    primary key.
  RETURN QUERY
    SELECT d.id, d.user_id, d.company_id, d.storage_path, d.sha256_hash, d.file_name, NULL::timestamptz
    FROM (
      SELECT q.id, (q.created_at AT TIME ZONE 'UTC') AS queued_at
      FROM public.document_attachments q
      WHERE q.is_current_version = true
        AND NOT EXISTS (
          SELECT 1 FROM public.document_integrity_checks c WHERE c.document_id = q.id
        )
      ORDER BY (q.created_at AT TIME ZONE 'UTC') ASC
      LIMIT v_limit
    ) batch
    JOIN public.document_attachments d ON d.id = batch.id
    ORDER BY batch.queued_at ASC;

  GET DIAGNOSTICS v_found = ROW_COUNT;
  IF v_found >= v_limit THEN
    RETURN;
  END IF;

  -- 2. The rest of the batch: least recently checked first.
  RETURN QUERY
    SELECT d.id, d.user_id, d.company_id, d.storage_path, d.sha256_hash, d.file_name, last_check.checked_at
    FROM public.document_attachments d
    CROSS JOIN LATERAL (
      SELECT c.checked_at
      FROM public.document_integrity_checks c
      WHERE c.document_id = d.id
      ORDER BY c.checked_at DESC
      LIMIT 1
    ) last_check
    WHERE d.is_current_version = true
    ORDER BY last_check.checked_at ASC, d.created_at ASC
    LIMIT v_limit - v_found;
END;
$$;

REVOKE ALL ON FUNCTION public.next_documents_for_integrity_check(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_documents_for_integrity_check(integer) TO service_role;

NOTIFY pgrst, 'reload schema';
