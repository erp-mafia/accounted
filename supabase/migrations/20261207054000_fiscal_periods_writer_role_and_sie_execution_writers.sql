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
