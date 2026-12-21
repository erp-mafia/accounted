-- A byrå's test client: a client company whose books are made up, that the
-- byrå's people and keys reach like any client, and from which nothing leaves.
-- pg-test: tests/pg/byra-test-client.pg.test.ts
--
-- WHY
-- ---
-- Byråer build their own integrations against the API. A test key is a dry
-- run against a real client, and each company to build against has so far
-- been made by hand. A test client is a sandbox (company_settings.is_sandbox
-- = true) on the byrå's team: every gate that keeps the anonymous demo from
-- sending, filing, paying or calling a paid service holds for it, whatever
-- door asks, and its books come from the demo's own seed.
--
-- One definition: a byrå's test client is a live company on a byrå team
-- whose settings row says is_sandbox. No anonymous visitor's sandbox is on a
-- byrå team (they have no team, or the visitor's personal one).
--
-- WHAT
-- ----
-- 1. create_byra_test_client(p_team_id, p_actor, p_name): service_role only.
--    The actor must be an owner or admin of a byrå team. Answers the live
--    test client when the byrå has one (created false), else makes it: the
--    company through create_company_for_user (the actor owns it, the team
--    sync gives the byrå its access, as for every client the byrå makes) and
--    its settings row with is_sandbox = true, which the sandbox trigger lets
--    service_role write. One per byrå, under a lock on the team.
-- 2. remove_byra_test_client(p_team_id, p_actor, p_company_id): service_role
--    only, owner or admin. Archives the company: it leaves every list, and a
--    key that reached only it reaches nothing (validate_and_increment_api_key
--    skips archived companies). A new one can then be made.
-- 3. cleanup_expired_sandbox_users never visits the maker of a test client.
--    It visited every user with a sandbox settings row and tore down all of
--    that user's sandboxes, and a test client's row names the real person who
--    made it. Copied from 20261109185036 (the latest definition) with that
--    one filter, keyed on the byrå team rather than on auth.users.is_anonymous,
--    which older GoTrue images (the CI image among them) lack. The anonymous
--    visitor's sandbox is torn down as before. statement_timeout and the
--    grants are restated: CREATE OR REPLACE resets proconfig.
-- 4. byra_company_payers refuses a sandbox company: a byrå never pays for its
--    test client, nor asks it to pay.
--
-- ROLLING DEPLOY: additive functions and a trigger. Old code never calls the
-- new functions; the cleanup keeps its signature and return shape.

SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. create_byra_test_client
-- =============================================================================

CREATE FUNCTION public.create_byra_test_client(
  p_team_id uuid,
  p_actor uuid,
  p_name text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_company_id uuid;
BEGIN
  IF p_team_id IS NULL OR p_actor IS NULL THEN
    RAISE EXCEPTION 'create_byra_test_client: team and actor are required' USING ERRCODE = '22023';
  END IF;
  IF p_name IS NULL OR length(btrim(p_name)) = 0 THEN
    RAISE EXCEPTION 'create_byra_test_client: a name is required' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.team_members tm
    JOIN public.teams t ON t.id = tm.team_id
    WHERE tm.team_id = p_team_id
      AND tm.user_id = p_actor
      AND tm.role IN ('owner', 'admin')
      AND t.kind = 'byra'
  ) THEN
    RAISE EXCEPTION 'Only a byrå''s owners and admins make its test client' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('byra-test-client:' || p_team_id::text, 0));

  SELECT c.id INTO v_company_id
  FROM public.companies c
  JOIN public.company_settings cs ON cs.company_id = c.id AND cs.is_sandbox IS TRUE
  WHERE c.team_id = p_team_id
    AND c.archived_at IS NULL
  ORDER BY c.created_at
  LIMIT 1;

  IF v_company_id IS NOT NULL THEN
    RETURN jsonb_build_object('company_id', v_company_id, 'created', false);
  END IF;

  v_company_id := public.create_company_for_user(p_actor, btrim(p_name), 'enskild_firma', p_team_id);

  INSERT INTO public.company_settings (user_id, company_id, company_name, is_sandbox)
  VALUES (p_actor, v_company_id, btrim(p_name), true);

  RETURN jsonb_build_object('company_id', v_company_id, 'created', true);
END;
$$;

COMMENT ON FUNCTION public.create_byra_test_client(uuid, uuid, text) IS
  'The byrå''s test client: answers the live one, else makes a sandbox client company (is_sandbox) on the byrå team, owned by the actor. Owner or admin of a byrå team only; service_role only. The application seeds its books.';

REVOKE ALL ON FUNCTION public.create_byra_test_client(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_byra_test_client(uuid, uuid, text) TO service_role;

-- =============================================================================
-- 2. remove_byra_test_client
-- =============================================================================

CREATE FUNCTION public.remove_byra_test_client(
  p_team_id uuid,
  p_actor uuid,
  p_company_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.team_members tm
    JOIN public.teams t ON t.id = tm.team_id
    WHERE tm.team_id = p_team_id
      AND tm.user_id = p_actor
      AND tm.role IN ('owner', 'admin')
      AND t.kind = 'byra'
  ) THEN
    RAISE EXCEPTION 'Only a byrå''s owners and admins remove its test client' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('byra-test-client:' || p_team_id::text, 0));

  -- Only the team's own sandbox: a real client is never archived here.
  UPDATE public.companies c
     SET archived_at = now(),
         archived_by = p_actor
   WHERE c.id = p_company_id
     AND c.team_id = p_team_id
     AND c.archived_at IS NULL
     AND EXISTS (
       SELECT 1 FROM public.company_settings cs
       WHERE cs.company_id = c.id AND cs.is_sandbox IS TRUE
     );

  RETURN FOUND;
END;
$$;

COMMENT ON FUNCTION public.remove_byra_test_client(uuid, uuid, uuid) IS
  'Archives the byrå''s test client (a sandbox company on the team); false when the company is not one. Owner or admin of a byrå team only; service_role only.';

REVOKE ALL ON FUNCTION public.remove_byra_test_client(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.remove_byra_test_client(uuid, uuid, uuid) TO service_role;

-- =============================================================================
-- 3. cleanup_expired_sandbox_users: never a test client's maker
-- =============================================================================

CREATE OR REPLACE FUNCTION public.cleanup_expired_sandbox_users(
  p_max_age_hours int DEFAULT 24,
  p_limit int DEFAULT NULL,
  p_offset int DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout TO '290s'
AS $$
DECLARE
  v_user_id uuid;
  v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
  v_attempted integer := 0;
  v_cleaned integer := 0;
  v_sandbox_failed integer := 0;
  v_failed integer := 0;
  v_orphans integer := 0;
  v_failures jsonb := '[]'::jsonb;
  v_sqlstate text;
  v_message text;
  v_schema text;
  v_table text;
  v_constraint text;
  v_context text;
BEGIN
  FOR v_user_id IN
    SELECT cs.user_id
    FROM public.company_settings cs
    WHERE cs.is_sandbox = true
      -- A byrå's test client is a sandbox too, and its settings row names the
      -- real person who made it: that person is never visited, whatever
      -- other sandbox they may have.
      AND NOT EXISTS (
        SELECT 1
        FROM public.company_settings own
        JOIN public.companies c ON c.id = own.company_id
        JOIN public.teams t ON t.id = c.team_id AND t.kind = 'byra'
        WHERE own.user_id = cs.user_id
          AND own.is_sandbox IS TRUE
      )
    GROUP BY cs.user_id
    HAVING min(cs.created_at) < now() - interval '1 hour' * p_max_age_hours
    ORDER BY min(cs.created_at), cs.user_id
    OFFSET v_offset
    LIMIT p_limit
  LOOP
    v_attempted := v_attempted + 1;
    BEGIN
      PERFORM public.cleanup_sandbox_user(v_user_id);
      v_cleaned := v_cleaned + 1;
    EXCEPTION WHEN OTHERS THEN
      v_sandbox_failed := v_sandbox_failed + 1;
      GET STACKED DIAGNOSTICS
        v_sqlstate = RETURNED_SQLSTATE,
        v_message = MESSAGE_TEXT,
        v_schema = SCHEMA_NAME,
        v_table = TABLE_NAME,
        v_constraint = CONSTRAINT_NAME,
        v_context = PG_EXCEPTION_CONTEXT;
      v_failures := v_failures || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'user_id', v_user_id,
        'kind', 'sandbox',
        'sqlstate', v_sqlstate,
        'message', left(v_message, 500),
        'table', CASE WHEN NULLIF(v_table, '') IS NOT NULL
                      THEN concat_ws('.', NULLIF(v_schema, ''), v_table) END,
        'constraint', NULLIF(v_constraint, ''),
        'context', left(NULLIF(v_context, ''), 1000)
      )));
      RAISE WARNING 'Failed to clean up sandbox user %: %', v_user_id, SQLERRM;
    END;
  END LOOP;
  v_failed := v_sandbox_failed;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'auth' AND table_name = 'users'
      AND column_name = 'is_anonymous'
  ) THEN
    FOR v_user_id IN
      SELECT u.id
      FROM auth.users u
      WHERE u.is_anonymous = true
        AND u.created_at < now() - interval '1 hour' * p_max_age_hours
        AND NOT EXISTS (
          SELECT 1 FROM public.company_settings cs WHERE cs.user_id = u.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.companies c WHERE c.created_by = u.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.company_members cm WHERE cm.user_id = u.id
        )
      ORDER BY u.created_at
      LIMIT p_limit
    LOOP
      BEGIN
        DELETE FROM auth.users WHERE id = v_user_id;
        v_orphans := v_orphans + 1;
      EXCEPTION WHEN OTHERS THEN
        v_failed := v_failed + 1;
        GET STACKED DIAGNOSTICS
          v_sqlstate = RETURNED_SQLSTATE,
          v_message = MESSAGE_TEXT,
          v_schema = SCHEMA_NAME,
          v_table = TABLE_NAME,
          v_constraint = CONSTRAINT_NAME,
          v_context = PG_EXCEPTION_CONTEXT;
        v_failures := v_failures || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
          'user_id', v_user_id,
          'kind', 'orphan',
          'sqlstate', v_sqlstate,
          'message', left(v_message, 500),
          'table', CASE WHEN NULLIF(v_table, '') IS NOT NULL
                        THEN concat_ws('.', NULLIF(v_schema, ''), v_table) END,
          'constraint', NULLIF(v_constraint, ''),
          'context', left(NULLIF(v_context, ''), 1000)
        )));
        RAISE WARNING 'Failed to clean up orphaned anonymous user %: %', v_user_id, SQLERRM;
      END;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'cleaned', v_cleaned,
    'failed', v_failed,
    'orphans_removed', v_orphans,
    'attempted', v_attempted,
    'next_offset', v_offset + v_sandbox_failed,
    'failures', v_failures
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_sandbox_users(int, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_sandbox_users(int, int, int) TO service_role;

-- =============================================================================
-- 4. A byrå never pays for a sandbox company
-- =============================================================================

CREATE FUNCTION public.byra_company_payers_refuse_sandbox()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.company_settings cs
    WHERE cs.company_id = NEW.company_id AND cs.is_sandbox IS TRUE
  ) THEN
    RAISE EXCEPTION 'A sandbox company is never paid for: its books are made up'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.byra_company_payers_refuse_sandbox() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER byra_company_payers_refuse_sandbox
  BEFORE INSERT OR UPDATE OF company_id, payer ON public.byra_company_payers
  FOR EACH ROW EXECUTE FUNCTION public.byra_company_payers_refuse_sandbox();

NOTIFY pgrst, 'reload schema';
