-- api_keys: keys are minted on the server only, and a member session may
-- revoke a key or set its unattended commit limit, nothing more.
-- pg-test: tests/pg/api-keys-member-writes.pg.test.ts
--
-- WHY
-- ---
-- Every key the app mints is minted on the service role: the settings route
-- through create_api_key_with_allowlist (service role only), the OAuth token
-- endpoint, and create_service_account_key. Those paths hold the rules a key
-- is minted under: at most ten live keys, the name reserved for the OAuth
-- connector, the stage-and-approve separation-of-duties check and its
-- acknowledgement (sod_acknowledged_at/by), and the per-minute limit
-- (rate_limit_rpm, raised only for a partner client's keys, at most
-- PARTNER_RATE_LIMIT_MAX). After that the app changes a key from the member
-- session in two ways only: revoking it (lib/auth/api-keys.ts revokeApiKey)
-- and setting its unattended commit limit (PATCH /api/settings/api-keys/[id]),
-- which keeps name and scopes fixed on purpose.
--
-- The member policies still let an owner or admin write api_keys directly
-- through the Data API: insert a key outside those rules, with any member
-- recorded as the one who acknowledged the separation of duties; widen a
-- key's scopes after it was minted; raise its per-minute limit or reset its
-- counters; bring a revoked key back; or delete a key row. The 20260902090000
-- guard freezes the identity and credential columns and the 20261102200822
-- policies ask for an MFA-assured session; neither limits the rest.
--
-- WHAT
-- ----
-- The insert and delete policies go, and anon and authenticated lose INSERT,
-- DELETE and TRUNCATE. The restrictive api_keys_insert_requires_mfa policy
-- stays: with no permissive insert policy it admits nothing, and it keeps
-- refusing a skipped-MFA session should a grant ever come back. UPDATE keeps
-- its grant and its policies, and a trigger refuses an end-user update (JWT
-- role anon or authenticated, as in api_keys_guard_jwt_writes) that changes
-- any column but unattended_commit_limit and revoked_at, or that changes
-- revoked_at other than from empty to a time. The service role, pg_cron,
-- migrations and trigger cascades are not end-user sessions and pass.

DROP POLICY IF EXISTS api_keys_insert ON public.api_keys;
DROP POLICY IF EXISTS api_keys_delete ON public.api_keys;

REVOKE INSERT, DELETE, TRUNCATE ON TABLE public.api_keys FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.api_keys_guard_member_updates()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NOT public.jwt_caller_is_end_user() OR pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'api_keys: a revoked key stays revoked'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF (to_jsonb(NEW) - ARRAY['revoked_at', 'unattended_commit_limit', 'updated_at'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['revoked_at', 'unattended_commit_limit', 'updated_at']) THEN
    RAISE EXCEPTION 'api_keys: a member session may only revoke a key or set its unattended commit limit'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

-- Named to run right after api_keys_guard_jwt_writes and before the triggers
-- that fill columns in (api_keys_set_agent_identity, set_updated_at_api_keys),
-- so it judges the row as the session wrote it.
DROP TRIGGER IF EXISTS api_keys_guard_member_updates ON public.api_keys;
CREATE TRIGGER api_keys_guard_member_updates
  BEFORE UPDATE ON public.api_keys
  FOR EACH ROW EXECUTE FUNCTION public.api_keys_guard_member_updates();
