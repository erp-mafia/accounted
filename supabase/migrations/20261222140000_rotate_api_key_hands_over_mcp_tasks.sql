-- pg-test: tests/pg/api-key-rotate.pg.test.ts
-- rotate_api_key hands the old key's unexpired MCP tasks to the replacement
-- (mcp_tasks.api_key_id), so a client that rotates can still poll, collect
-- and cancel the tasks it started. Otherwise unchanged from 20261221100000.
CREATE OR REPLACE FUNCTION public.rotate_api_key(
  p_old_id uuid,
  p_actor uuid,
  p_key_hash text,
  p_key_prefix text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_old public.api_keys;
  v_new public.api_keys;
  v_company_ids uuid[];
  v_read_only_ids uuid[];
BEGIN
  -- Service-account revocation locks the account before updating its keys.
  PERFORM sa.id
    FROM public.service_accounts sa
    JOIN public.api_keys k ON k.service_account_id = sa.id
   WHERE k.id = p_old_id AND k.revoked_at IS NULL
   FOR SHARE OF sa;

  -- Allowlist replacement, revoke and concurrent rotates serialize here.
  SELECT * INTO v_old FROM public.api_keys
   WHERE id = p_old_id AND revoked_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'api_key_not_found' USING ERRCODE = 'P0002';
  END IF;

  PERFORM cm.user_id
    FROM public.company_members cm
    JOIN public.companies c ON c.id = cm.company_id AND c.archived_at IS NULL
   WHERE cm.company_id = v_old.company_id AND cm.user_id = p_actor
     AND cm.role IN ('owner', 'admin')
   FOR SHARE OF cm;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'key_company_admin_required' USING ERRCODE = 'PT403';
  END IF;

  IF v_old.client IS NOT NULL OR public.api_key_is_connector(
    v_old.name, v_old.refresh_token_hash, v_old.service_account_id
  ) THEN
    RAISE EXCEPTION 'rotation_not_supported' USING ERRCODE = 'PT409';
  END IF;

  -- A person's key can also act in other companies as that person.
  IF v_old.service_account_id IS NULL AND v_old.user_id IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'key_owner_required' USING ERRCODE = 'AK403';
  END IF;

  -- Keep the principal and its current rate-limit window. Insert before
  -- revoking so the existing agent identity still has a live key.
  INSERT INTO public.api_keys (
    user_id, company_id, service_account_id, agent_identity_id,
    name, scopes, mode, rate_limit_rpm, request_count, rate_limit_window_start,
    unattended_commit_limit, sod_acknowledged_at, sod_acknowledged_by, key_hash, key_prefix
  ) VALUES (
    v_old.user_id, v_old.company_id, v_old.service_account_id, v_old.agent_identity_id,
    v_old.name, v_old.scopes, v_old.mode, v_old.rate_limit_rpm, v_old.request_count, v_old.rate_limit_window_start,
    v_old.unattended_commit_limit, v_old.sod_acknowledged_at, v_old.sod_acknowledged_by, p_key_hash, p_key_prefix
  ) RETURNING * INTO v_new;

  WITH copied AS (
    INSERT INTO public.api_key_companies (api_key_id, company_id, access, created_at)
    SELECT v_new.id, company_id, access, created_at
      FROM public.api_key_companies WHERE api_key_id = v_old.id
    RETURNING company_id, access, created_at
  )
  SELECT array_agg(company_id ORDER BY created_at, company_id),
         array_agg(company_id ORDER BY created_at, company_id) FILTER (WHERE access = 'read')
    INTO v_company_ids, v_read_only_ids FROM copied;

  -- MCP Tasks are owned by the key id (tasks/get and tasks/cancel match
  -- mcp_tasks.api_key_id). Hand the old key's unexpired tasks to the
  -- replacement, or a client that rotates cannot collect or cancel what it
  -- started. Same user and the same company grant (copied above); every read
  -- still rechecks that the owner reaches the task's company.
  UPDATE public.mcp_tasks
     SET api_key_id = v_new.id
   WHERE api_key_id = v_old.id
     AND user_id = v_old.user_id
     AND expires_at > now();

  UPDATE public.api_keys SET revoked_at = now() WHERE id = v_old.id;

  INSERT INTO public.audit_log (
    user_id, company_id, action, table_name, record_id, actor_id, old_state, new_state, description
  ) VALUES (
    p_actor, v_old.company_id, 'SECURITY_EVENT', 'api_keys', v_new.id, p_actor,
    jsonb_build_object('id', v_old.id), jsonb_build_object('id', v_new.id), 'api_key.rotated'
  );

  RETURN jsonb_build_object(
    'id', v_new.id, 'key_prefix', v_new.key_prefix, 'name', v_new.name, 'scopes', v_new.scopes,
    'mode', v_new.mode, 'created_at', v_new.created_at, 'rate_limit_rpm', v_new.rate_limit_rpm,
    'unattended_commit_limit', v_new.unattended_commit_limit, 'service_account_id', v_new.service_account_id,
    'company_ids', v_company_ids, 'read_only_company_ids', v_read_only_ids,
    'sod_acknowledged_at', v_new.sod_acknowledged_at, 'sod_acknowledged_by', v_new.sod_acknowledged_by
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rotate_api_key(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rotate_api_key(uuid, uuid, text, text) TO service_role;

NOTIFY pgrst, 'reload schema';
