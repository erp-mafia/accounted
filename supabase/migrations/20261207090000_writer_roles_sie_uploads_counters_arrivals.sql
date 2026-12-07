-- Writes that only the writing roles' flows make are taken from the writing
-- roles only: owner, admin and member.
--
-- A viewer reads, and the invoicing role (`invoicer`, 20261027130000) writes
-- only through the service-role client of its invoice routes: neither writes
-- anything through its own session. Four places still took such a write,
-- because each asked for a membership and not for a writing role:
--
-- 1. The sie-files bucket. sie_files_insert admitted every member but the
--    invoicing role (user_company_ids), so a viewer could put files into the
--    company's SIE folder. Every door that uploads there is a writer's: the
--    upload link (POST /api/import/sie/upload) and the import itself
--    (/api/import/sie/execute, the pending-operation commit, the provider
--    migration's /import-sie) refuse a viewer, the provider migration's
--    /sie-data step now does too, the API-key and cron doors run on the
--    service role, and no SIE import starts without owner, admin or member
--    since 20261207054000. The policy keeps its membership test and adds the
--    writer test, so it only narrows.
-- 2. generate_delivery_note_number drew a följesedel number for any member.
--    Its session callers (the invoice create, finalize, send and mark-sent
--    routes) refuse a viewer, the invoicing role's invoice routes draw on
--    the service-role client, and a number is only ever drawn to be written
--    into invoices, which the writer guard refuses to a non-writer anyway.
--    Body otherwise as 20261101120100.
-- 3. check_and_increment_inbox_quota counted for any member. Its session
--    callers (the invoice inbox's /upload, /upload/create and
--    /items/:id/retry-extraction) refuse a viewer and the invoicing role; the
--    inbound mail, WhatsApp and v1 doors count on the service role. A member
--    who uploads nothing could otherwise run the company's quota, which the
--    inbound doors share, to its cap for the day. Body otherwise as
--    20260901100000.
-- 4. arrivals and arrival_outputs took an insert from every member but the
--    invoicing role. Their session writers are the upload, import and sync
--    doors, each of which also writes documents or transactions, which the
--    writer guard refuses to a non-writer. They get aa_enforce_company_writer_role,
--    the table-level guard of the other company tables (20260902093000):
--    an end-user session that is not owner, admin or member of the row's
--    company cannot insert it. Service role, cron, migrations and trigger
--    cascades pass as before; the append-only triggers are untouched.
--
-- The writer test everywhere is caller_can_write_company, the guard's own
-- predicate. Enforcement triggers of migration 017 are not touched.
--
-- pg-test: covered-by tests/pg/writer-roles-sie-uploads-counters-arrivals.pg.test.ts

-- =============================================================================
-- 1. sie-files: uploads from the roles that may import
-- =============================================================================

DROP POLICY IF EXISTS sie_files_insert ON storage.objects;

CREATE POLICY sie_files_insert
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'sie-files'
    AND (storage.foldername(name))[1]::uuid IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company((storage.foldername(name))[1]::uuid)
  );

-- =============================================================================
-- 2. The delivery-note counter
-- =============================================================================

CREATE OR REPLACE FUNCTION public.generate_delivery_note_number(p_company_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_number INTEGER;
  v_year TEXT;
  v_trusted boolean;
BEGIN
  -- Same fail-closed rule as generate_invoice_number: only a service_role or
  -- a direct database connection with no auth.uid() is trusted without a
  -- membership in the company.
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  -- A writing role (owner, admin, member), not any membership: a viewer or
  -- the invoicing role's own session draws no number. The invoicing role's
  -- invoice routes draw on the service-role client, trusted above.
  IF NOT v_trusted AND NOT public.caller_can_write_company(p_company_id) THEN
    RAISE EXCEPTION 'unauthorized: caller may not write company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.company_settings
  SET next_delivery_note_number = next_delivery_note_number + 1,
      updated_at = now()
  WHERE company_id = p_company_id
  RETURNING next_delivery_note_number - 1
  INTO v_number;

  IF v_number IS NULL THEN
    RAISE EXCEPTION 'Company settings not found for company %', p_company_id;
  END IF;

  v_year := EXTRACT(YEAR FROM public.stockholm_today())::TEXT;
  -- At least three digits, never cut: LPAD truncates a longer string.
  RETURN 'FS-' || v_year || LPAD(v_number::TEXT, GREATEST(3, length(v_number::TEXT)), '0');
END;
$function$;

-- =============================================================================
-- 3. The inbox quota
-- =============================================================================

CREATE OR REPLACE FUNCTION public.check_and_increment_inbox_quota(
  p_company_id uuid,
  p_minute_max integer,
  p_day_max integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $function$
DECLARE
  v_minute_key   text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI');
  v_day_key      text := to_char(now() AT TIME ZONE 'Europe/Stockholm', 'YYYY-MM-DD');
  v_minute_count integer;
  v_day_count    integer;
  v_trusted      boolean;
BEGIN
  -- New gate: this function had no authorization check at all, and it keeps
  -- authenticated EXECUTE because both a session client and a service client
  -- call it (see the caller list at the top of this file). The REVOKE alone
  -- therefore stops only the anon key: without this guard any signed-in user
  -- could still run any other tenant's intake quota to the cap. Same
  -- fail-closed rule as generate_invoice_number.
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );

  -- A writing role (owner, admin, member), not any membership: the session
  -- doors that count here (upload, upload/create, retry-extraction) refuse a
  -- viewer and the invoicing role, so neither may run the company's quota,
  -- which the inbound doors share, to its cap.
  IF NOT v_trusted AND NOT public.caller_can_write_company(p_company_id) THEN
    RAISE EXCEPTION 'unauthorized: caller may not write company %', p_company_id
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.inbox_rate_counters (company_id, window_kind, window_key, count)
  VALUES (p_company_id, 'minute', v_minute_key, 1)
  ON CONFLICT (company_id, window_kind, window_key)
  DO UPDATE SET count = inbox_rate_counters.count + 1, updated_at = now()
  RETURNING count INTO v_minute_count;

  IF v_minute_count > p_minute_max THEN
    UPDATE public.inbox_rate_counters
      SET count = count - 1
      WHERE company_id = p_company_id
        AND window_kind = 'minute'
        AND window_key = v_minute_key;
    RETURN jsonb_build_object('ok', false, 'scope', 'minute', 'retry_after_sec', 60);
  END IF;

  INSERT INTO public.inbox_rate_counters (company_id, window_kind, window_key, count)
  VALUES (p_company_id, 'day', v_day_key, 1)
  ON CONFLICT (company_id, window_kind, window_key)
  DO UPDATE SET count = inbox_rate_counters.count + 1, updated_at = now()
  RETURNING count INTO v_day_count;

  IF v_day_count > p_day_max THEN
    UPDATE public.inbox_rate_counters
      SET count = count - 1
      WHERE company_id = p_company_id
        AND window_kind = 'day'
        AND window_key = v_day_key;
    UPDATE public.inbox_rate_counters
      SET count = count - 1
      WHERE company_id = p_company_id
        AND window_kind = 'minute'
        AND window_key = v_minute_key;
    RETURN jsonb_build_object('ok', false, 'scope', 'day', 'retry_after_sec', 3600);
  END IF;

  RETURN jsonb_build_object('ok', true);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.generate_invoice_number(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.generate_invoice_number(uuid, uuid, text)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.generate_delivery_note_number(uuid) IS
  'Allocates the next delivery-note number for p_company_id. Requires the caller to hold a writing role in the company (owner, admin, member: caller_can_write_company); only a service_role or direct database connection with no auth.uid() is trusted without one. Raises 42501 otherwise. Not callable by anon.';

COMMENT ON FUNCTION public.check_and_increment_inbox_quota(uuid, integer, integer) IS
  'Atomic per-company minute and day quota for document-inbox intake. Requires the caller to hold a writing role in p_company_id (owner, admin, member: caller_can_write_company); only a service_role or direct database connection with no auth.uid() is trusted without one (the inbound email, WhatsApp and v1 paths). Raises 42501 otherwise. Not callable by anon.';

-- =============================================================================
-- 4. arrivals and arrival_outputs: the table-level writer guard
-- =============================================================================

DROP TRIGGER IF EXISTS aa_enforce_company_writer_role ON public.arrivals;
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.arrivals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

DROP TRIGGER IF EXISTS aa_enforce_company_writer_role ON public.arrival_outputs;
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.arrival_outputs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();
