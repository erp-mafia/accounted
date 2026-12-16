-- A register import ends by itself when every record it noted was imported.
-- pg-test: tests/pg/provider-migration-finishes-when-imported.pg.test.ts
--
-- advance_provider_migration_job (20260918141327, its only earlier
-- definition) ended a job as needs_attention when ANY record was in that
-- state. Most such records are invoices that came in and whose verifikat or
-- payment the import could not tell for certain. The job then waited for a
-- person to accept it, and refused every other register fetch of the company
-- until somebody did (migration_jobs_one_active_company).
--
-- The job now stops for a person only when a record was NOT imported: it has
-- no target_id, and retry_provider_migration_job can try it again. With every
-- noted record imported it ends as completed. Those records keep their state,
-- code and phase, as they do after an acceptance, so the result goes on
-- listing them, and review_accepted_at stays NULL: nobody accepted anything.
--
-- That is the only condition that changed. A job already waiting is left as
-- it is: this runs when a job leaves its last phase.
CREATE OR REPLACE FUNCTION public.advance_provider_migration_job(p_job_id uuid,p_worker_id uuid,p_attempt integer)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE j public.migration_jobs;
BEGIN
  j:=lock_provider_migration_job(p_job_id,p_worker_id,p_attempt);
  IF j.phase='import' AND NOT EXISTS(SELECT 1 FROM migration_job_chunks WHERE job_id=j.id AND state='pending') THEN
    UPDATE migration_jobs SET phase='link' WHERE id=j.id;
  ELSIF j.phase='link' AND NOT EXISTS(SELECT 1 FROM migration_job_chunks WHERE job_id=j.id AND state='imported') THEN
    UPDATE migration_jobs SET phase='reconcile' WHERE id=j.id;
  ELSIF j.phase='reconcile' AND NOT EXISTS(SELECT 1 FROM migration_job_chunks WHERE job_id=j.id AND state='linked') THEN
    UPDATE migration_jobs SET phase='settle' WHERE id=j.id;
  ELSIF j.phase='settle' AND NOT EXISTS(SELECT 1 FROM migration_job_chunks WHERE job_id=j.id AND state='planned') THEN
    UPDATE migration_jobs SET state=CASE WHEN EXISTS(SELECT 1 FROM migration_job_chunks
        WHERE job_id=j.id AND state='needs_attention' AND target_id IS NULL)
      THEN 'needs_attention' ELSE 'completed' END,phase='completed',worker_id=NULL,lease_until=NULL WHERE id=j.id;
    UPDATE provider_consents SET status=1 WHERE id=j.consent_id AND status=0;
  ELSE RAISE EXCEPTION 'MIGRATION_PHASE_NOT_FINISHED'; END IF;
END $$;

REVOKE ALL ON FUNCTION public.advance_provider_migration_job(uuid,uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.advance_provider_migration_job(uuid,uuid,integer) TO service_role;
