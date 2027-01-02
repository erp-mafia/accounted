-- api_key_caller: who is calling with an API key, in one round trip.
--
-- Every call with a key (MCP, v1, /api/events) asked the database twice at
-- once, for the key and for what the byrå limits on the connection, and then
-- again, after that answer, for the person's membership in the company the
-- call names and for the name of a registered client. Each wait is a round
-- trip of its own, ahead of the work the caller asked for.
--
-- Nothing is decided here that was decided elsewhere before:
--   * key: the row validate_and_increment_api_key answers, which still
--     authenticates the key and counts the call;
--   * limits: the rows connection_limits_for_key answers;
--   * client_name: the name a 'registered:<id>' client gave itself, null for
--     every other key;
--   * membership: with p_membership, the row readLiveMembership
--     (src/lib/company/company-access.ts) reads, in the shape it reads it:
--     the key's person in company p_company_id, else in the key's default
--     company, and a null row when they are no member of a live company with
--     that id. Left out when it was not asked for and when there is no
--     company to ask about.
-- NULL for a key with no live row, as validate_and_increment_api_key answers
-- none. A key over its limit gets its row and nothing else: it is refused.
--
-- ROLLING DEPLOY
--   * new database, old code: nothing calls the function;
--   * new code, old database: PostgREST answers PGRST202, and validateApiKey
--     asks the two functions as before.

CREATE FUNCTION public.api_key_caller(
  p_key_hash   text,
  p_count      boolean DEFAULT true,
  p_membership boolean DEFAULT false,
  p_company_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key        record;
  v_limits     jsonb;
  v_caller     jsonb;
  v_company_id uuid;
BEGIN
  -- First, since the validation locks the key's row until the end: calls on
  -- one key wait for each other there.
  SELECT coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb)
  INTO v_limits
  FROM public.connection_limits_for_key(p_key_hash) l;

  SELECT * INTO v_key FROM public.validate_and_increment_api_key(p_key_hash, p_count);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_caller := jsonb_build_object('key', to_jsonb(v_key));
  IF v_key.rate_limited THEN
    RETURN v_caller;
  END IF;

  v_caller := v_caller || jsonb_build_object(
    'limits', v_limits,
    -- Only a whole uuid is cast: a client of another shape has no name here,
    -- and must not fail the key.
    'client_name', CASE
      WHEN v_key.client ~* '^registered:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN (
        SELECT r.client_name
        FROM public.oauth_client_registrations r
        WHERE r.id = split_part(v_key.client, ':', 2)::uuid
      )
    END
  );

  v_company_id := coalesce(p_company_id, v_key.company_id);
  IF p_membership AND v_company_id IS NOT NULL THEN
    v_caller := v_caller || jsonb_build_object('membership', jsonb_build_object(
      'company_id', v_company_id,
      'row', (
        SELECT jsonb_build_object(
          'role', cm.role,
          'companies', jsonb_build_object(
            'name', c.name,
            'org_number', c.org_number,
            'company_settings', (
              SELECT jsonb_build_object('company_name', cs.company_name, 'org_number', cs.org_number)
              FROM public.company_settings cs
              WHERE cs.company_id = c.id
            )
          )
        )
        FROM public.company_members cm
        JOIN public.companies c ON c.id = cm.company_id AND c.archived_at IS NULL
        WHERE cm.user_id = v_key.user_id
          AND cm.company_id = v_company_id
      )
    ));
  END IF;

  RETURN v_caller;
END;
$$;

COMMENT ON FUNCTION public.api_key_caller(text, boolean, boolean, uuid) IS
  'Who is calling with an API key, in one round trip: the key (validate_and_increment_api_key, which counts the call), the connection limits, a registered client''s name and, when asked, the person''s live membership. Called by validateApiKey.';

-- Reads and counts any key by its hash: the service role only.
REVOKE ALL ON FUNCTION public.api_key_caller(text, boolean, boolean, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.api_key_caller(text, boolean, boolean, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
