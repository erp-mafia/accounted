-- A räkenskapsår and the SIE import jobs that fill it are written only by
-- those who keep the books: owner, admin and member.
--
-- The invoicing-only role (`invoicer`, 20261027130000) is meant to reach the
-- invoicing tables and nothing else, and its own session writes nothing in the
-- books. Three SECURITY DEFINER doors still let it change a räkenskapsår,
-- because each shuts out `viewer` alone:
--   * redate_fiscal_period moves a year's dates and
--     delete_empty_fiscal_period removes an empty first year;
--   * authorize_sie_execution, the actor check of every SIE import job RPC
--     (start_sie_import_job, start_sie_append_job, replace_sie_import_job,
--     resume_sie_import_job, reconcile_sie_import), admits any role but
--     viewer, so the role could start an import and put a year on import
--     hold, which stops bookkeeping in it.
-- fiscal_periods is not among the tables enforce_company_writer_role guards:
-- 20260902093000 attached the guard where membership-only SECURITY DEFINER
-- writers reached, and these doors came later.
--
-- 1. fiscal_periods gets aa_enforce_company_writer_role, the table-level guard
--    journal_entries, invoices, voucher_sequences and the other company
--    tables already carry: an end-user session that is not owner, admin or
--    member of the company cannot insert, update or delete a row, directly or
--    inside a SECURITY DEFINER body. Service role, cron, migrations and
--    trigger cascades pass as before. Every session write to the table today
--    comes from a writer (the RLS policies require current_user_can_write();
--    the RPCs refuse viewer, and owner/admin where they are stricter), so
--    writers see no change.
-- 2. authorize_sie_execution requires owner, admin or member for the job's
--    actor, from a session and from the service-role doors alike. Body
--    otherwise as 20260911140515.
-- 3. claim_sie_import_job and sweep_stalled_sie_import_jobs read "an actor who
--    can still write" the same way. Otherwise the worker would claim a job
--    whose actor became an invoicer, fail at lock_sie_execution (which calls
--    authorize_sie_execution) and leave the job retrying until the stall cap
--    with its year on hold; now the sweep stops it at once as it does for an
--    actor who left (a job that booked nothing fails and gives its year back;
--    one with booked verifikat pauses for an owner or administrator). Bodies
--    otherwise as 20261109171500.
--
-- Enforcement triggers of migration 017 are not touched.
--
-- pg-test: covered-by tests/pg/fiscal-year-and-sie-doors-writer-roles.pg.test.ts

DROP TRIGGER IF EXISTS aa_enforce_company_writer_role ON public.fiscal_periods;
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_periods
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE OR REPLACE FUNCTION public.authorize_sie_execution(p_company_id uuid, p_actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'role', '');
BEGIN
  IF p_actor IS NULL OR p_company_id IS NULL OR
     (v_role <> 'service_role' AND auth.uid() IS DISTINCT FROM p_actor) OR
     NOT EXISTS (SELECT 1 FROM public.company_members WHERE company_id = p_company_id
       AND user_id = p_actor AND role IN ('owner', 'admin', 'member')) THEN
    RAISE EXCEPTION 'SIE import requires company write access' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.authorize_sie_execution(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.claim_sie_import_job(p_worker_id uuid, p_import_id uuid DEFAULT NULL)
RETURNS public.sie_imports LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_job public.sie_imports;
BEGIN
  IF p_worker_id IS NULL THEN RAISE EXCEPTION 'Worker identity required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('sie-platform-claim', 0));
  IF (SELECT count(*) FROM public.sie_imports WHERE lease_until > clock_timestamp()
      AND job_state NOT IN ('completed','undone','failed')) >= 2 THEN RETURN NULL; END IF;
  SELECT * INTO v_job FROM public.sie_imports
    WHERE job_state NOT IN ('completed','undone','failed')
      AND (p_import_id IS NULL OR id = p_import_id)
      AND (lease_until IS NULL OR lease_until <= clock_timestamp())
      AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())
      AND EXISTS (SELECT 1 FROM public.company_members m WHERE m.company_id = sie_imports.company_id
        AND m.user_id = coalesce(sie_imports.execution_actor_id,sie_imports.user_id) AND m.role IN ('owner', 'admin', 'member'))
      AND EXISTS (SELECT 1 FROM public.fiscal_periods p WHERE p.id = sie_imports.fiscal_period_id
        AND p.company_id = sie_imports.company_id AND p.import_hold = sie_imports.id)
    ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Nonblocking company acquisition avoids deadlocks with a committing worker.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('sie-company:' || v_job.company_id::text, 0)) THEN RETURN NULL; END IF;
  -- The claim moves nothing sie_job_progress reads, so the mark is the
  -- progress as the run starts, with the attempt this claim gives it.
  UPDATE public.sie_imports SET worker_id = p_worker_id,
    lease_until = clock_timestamp() + interval '2 minutes', job_attempt = job_attempt + 1,
    job_state = CASE job_phase WHEN 'prepare' THEN 'preparing' WHEN 'undo' THEN 'undoing'
      WHEN 'finalize' THEN 'finalizing' ELSE 'running' END,
    claim_mark = public.sie_job_progress(v_job) || '@' || (v_job.job_attempt + 1)
    WHERE id = v_job.id RETURNING * INTO v_job;
  RETURN v_job;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_sie_import_job(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_sie_import_job(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.sweep_stalled_sie_import_jobs() RETURNS SETOF jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job public.sie_imports;
  v_seen uuid[] := '{}';
  v_actor_left boolean;
  v_reason text;
  v_stop boolean;
  v_failable boolean;
  v_outcome text;
  v_message text;
BEGIN
  -- Serialised with the claims, so a sweep and a claim never judge the same
  -- job at once. Both are short and never write ledger rows.
  PERFORM pg_advisory_xact_lock(hashtextextended('sie-platform-claim', 0));
  LOOP
    -- The jobs a claim would consider (unfinished, unleased, due, holding
    -- their year), narrowed to the two cases this sweep counts.
    SELECT j.* INTO v_job FROM public.sie_imports j
      WHERE j.job_state NOT IN ('completed','undone','failed')
        AND NOT (j.id = ANY(v_seen))
        AND (j.lease_until IS NULL OR j.lease_until <= clock_timestamp())
        AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= clock_timestamp())
        AND EXISTS (SELECT 1 FROM public.fiscal_periods p WHERE p.id = j.fiscal_period_id
          AND p.company_id = j.company_id AND p.import_hold = j.id)
        AND (NOT EXISTS (SELECT 1 FROM public.company_members m WHERE m.company_id = j.company_id
              AND m.user_id = coalesce(j.execution_actor_id, j.user_id) AND m.role IN ('owner', 'admin', 'member'))
          OR j.claim_mark = (public.sie_job_progress(j) || '@' || j.job_attempt))
      ORDER BY j.created_at FOR UPDATE OF j SKIP LOCKED LIMIT 1;
    EXIT WHEN NOT FOUND;
    v_seen := v_seen || v_job.id;
    -- Row first, then the company without waiting, as the claim does: a
    -- writer holds the company lock for its whole step, so a job in the
    -- middle of one is left alone and judged again on the next sweep.
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended('sie-company:' || v_job.company_id::text, 0));

    v_actor_left := NOT EXISTS (SELECT 1 FROM public.company_members m WHERE m.company_id = v_job.company_id
      AND m.user_id = coalesce(v_job.execution_actor_id, v_job.user_id) AND m.role IN ('owner', 'admin', 'member'));
    IF v_actor_left THEN
      v_reason := 'actor_not_member';
      v_stop := true;
    ELSE
      v_reason := CASE WHEN v_job.worker_id IS NULL THEN 'yielded_without_progress' ELSE 'lease_lapsed' END;
      -- consecutive_failures is the value before this one, as in record_sie_job_failure.
      v_stop := v_job.consecutive_failures + 1 >= 32;
    END IF;
    -- Booked nothing: what fail_sie_preparation may fail, extended to the
    -- vouchers phase before its first chunk commits (preparation only adds
    -- accounts and dimensions; renames and VAT defaults come in finalize).
    v_failable := v_job.job_kind = 'import' AND v_job.job_phase IN ('prepare','vouchers')
      AND NOT EXISTS (SELECT 1 FROM public.journal_entries e WHERE e.import_batch_id = v_job.id);

    IF v_stop AND v_failable THEN
      v_outcome := 'failed';
      v_message := CASE WHEN v_actor_left
        THEN 'Personen som startade importen har inte längre skrivbehörighet i företaget.'
        ELSE 'Importen kom inte vidare efter upprepade försök och har avbrutits.' END
        || ' Inga verifikationer bokfördes. Starta en ny import.';
      UPDATE public.sie_imports SET job_state = 'failed', status = 'failed',
        consecutive_failures = consecutive_failures + 1, error_message = v_message,
        worker_id = NULL, lease_until = NULL, job_attempt = job_attempt + 1, next_attempt_at = NULL
        WHERE id = v_job.id RETURNING * INTO v_job;
      UPDATE public.fiscal_periods SET import_hold = NULL
        WHERE id = v_job.fiscal_period_id AND company_id = v_job.company_id AND import_hold = v_job.id;
    ELSIF v_stop THEN
      v_outcome := 'paused';
      v_message := CASE WHEN v_actor_left
        THEN 'Personen som startade importen har inte längre skrivbehörighet i företaget. En ägare eller administratör kan trycka Fortsätt eller Ångra import.'
        ELSE 'Importen kom inte vidare efter upprepade försök och har pausats. Tryck Fortsätt för ett nytt försök eller Ångra import.' END;
      UPDATE public.sie_imports SET job_state = 'paused',
        consecutive_failures = consecutive_failures + 1, error_message = v_message,
        worker_id = NULL, lease_until = NULL, job_attempt = job_attempt + 1,
        next_attempt_at = 'infinity'::timestamptz
        WHERE id = v_job.id RETURNING * INTO v_job;
    ELSE
      v_outcome := 'retrying';
      v_message := 'Importen kom inte vidare vid senaste försöket och försöker igen automatiskt.';
      -- record_sie_job_failure's state and backoff, so a stall and a thrown
      -- step spend the same budget.
      UPDATE public.sie_imports SET consecutive_failures = consecutive_failures + 1,
        job_state = CASE WHEN consecutive_failures >= 2 THEN 'paused' ELSE 'reconciling' END,
        error_message = v_message, worker_id = NULL, lease_until = NULL,
        job_attempt = job_attempt + 1,
        next_attempt_at = clock_timestamp() + make_interval(secs => least(3600, 15 * power(2, least(consecutive_failures, 8)))::integer)
        WHERE id = v_job.id RETURNING * INTO v_job;
    END IF;

    RETURN NEXT jsonb_build_object('importId', v_job.id, 'companyId', v_job.company_id,
      'jobKind', v_job.job_kind, 'phase', v_job.job_phase, 'state', v_job.job_state,
      'outcome', v_outcome, 'reason', v_reason, 'consecutiveFailures', v_job.consecutive_failures,
      'attempt', v_job.job_attempt, 'holdReleased', v_outcome = 'failed');
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.sweep_stalled_sie_import_jobs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_stalled_sie_import_jobs() TO service_role;
