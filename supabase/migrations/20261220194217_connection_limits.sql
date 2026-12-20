-- connection_limits: what a byrå lets a connection do at the byrå's clients.
-- pg-test: tests/pg/connection-limits.pg.test.ts
--
-- WHAT
-- ----
-- A connection (an agent identity: an AI sign-in, an API key or a service
-- account) acts with its key's scopes and the role of the person it acts for.
-- An owner or admin of a byrå can now set, for the clients on the byrå's team:
--   * paused: the connection does nothing at those clients;
--   * levels: per permission (src/lib/permissions/catalog.ts) 'never', or
--     'propose' where a person approves what it stages.
-- A row without a company applies to every client of the team; the levels of a
-- row with one replace its levels there. A pause for every client holds at
-- every client, whatever a client's own row says. A limit only ever narrows: it gives a connection nothing
-- its key or its person does not hold. A connection without rows is not
-- touched, and neither is a company outside the team.
--
-- The row names the agent identity, not the key: a reconnect mints a new key
-- on the same identity, so a limit outlives it.
--
-- ROLLING DEPLOY
--   * new database, old code: nothing reads or writes the table;
--   * new code, old database: connection_limits_for_key is missing (PGRST202)
--     and the key is validated without limits. None can exist before this.

CREATE TABLE public.connection_limits (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id           uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  agent_identity_id uuid NOT NULL REFERENCES public.agent_identities(id) ON DELETE CASCADE,
  -- NULL: every client of the team.
  company_id        uuid REFERENCES public.companies(id) ON DELETE CASCADE,
  paused            boolean NOT NULL DEFAULT false,
  levels            jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT connection_limits_levels_check CHECK (
      jsonb_typeof(levels) = 'object'
      AND NOT jsonb_path_exists(levels, '$.* ? (@ != "never" && @ != "propose")')
    ),
  set_by            uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT connection_limits_one_per_place UNIQUE NULLS NOT DISTINCT (agent_identity_id, team_id, company_id)
);

COMMENT ON TABLE public.connection_limits IS
  'What a byrå lets a connection do at the clients on its team: paused, or per permission never/propose. Only narrows. company_id NULL is every client of the team; the levels of a row with a company replace its levels there, and its pause holds everywhere. Written by set_connection_limits, read by connection_limits_for_key.';

CREATE INDEX connection_limits_team_id_idx ON public.connection_limits (team_id);
CREATE INDEX connection_limits_company_id_idx ON public.connection_limits (company_id) WHERE company_id IS NOT NULL;

ALTER TABLE public.connection_limits ENABLE ROW LEVEL SECURITY;
-- No policy: read and written through the byrå's routes on the service role,
-- which ask for an owner or admin of the team first.
REVOKE ALL ON TABLE public.connection_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.connection_limits TO service_role;

CREATE TRIGGER set_updated_at_connection_limits
  BEFORE UPDATE ON public.connection_limits
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Every change, kept: who set what and when. Never updated or deleted by the app.
CREATE TABLE public.connection_limit_changes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id           uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  agent_identity_id uuid NOT NULL REFERENCES public.agent_identities(id) ON DELETE CASCADE,
  changed_by        uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  before            jsonb NOT NULL,
  after             jsonb NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.connection_limit_changes IS
  'History of connection_limits: the whole set of one connection at one team before and after each change, and who made it.';

CREATE INDEX connection_limit_changes_connection_idx
  ON public.connection_limit_changes (team_id, agent_identity_id, created_at DESC);

ALTER TABLE public.connection_limit_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.connection_limit_changes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.connection_limit_changes TO service_role;

-- The limits of one connection at one team, as the app reads and writes them:
-- [{"company_id": null | uuid, "paused": bool, "levels": {...}}, ...]
CREATE FUNCTION public.connection_limit_set(p_team_id uuid, p_agent_identity_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object('company_id', cl.company_id, 'paused', cl.paused, 'levels', cl.levels)
      ORDER BY cl.company_id NULLS FIRST
    ),
    '[]'::jsonb
  )
  FROM public.connection_limits cl
  WHERE cl.team_id = p_team_id
    AND cl.agent_identity_id = p_agent_identity_id;
$$;

REVOKE ALL ON FUNCTION public.connection_limit_set(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.connection_limit_set(uuid, uuid) TO service_role;

-- Replaces the limits of one connection at one team, as one transaction, and
-- keeps the change. The route has asked for an owner or admin; asked again
-- here, so no other caller can set a limit in someone's name. A row for a
-- company outside the team is refused. An empty row for the whole team says
-- nothing and is not stored; one for a company is an exception and is.
CREATE FUNCTION public.set_connection_limits(
  p_team_id uuid,
  p_agent_identity_id uuid,
  p_actor uuid,
  p_limits jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_before jsonb;
  v_after jsonb;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.team_members tm
    WHERE tm.team_id = p_team_id AND tm.user_id = p_actor AND tm.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'CONNECTION_LIMITS_FORBIDDEN: only an owner or admin of the team sets limits'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_limits) AS l(value)
    WHERE l.value ->> 'company_id' IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.companies c
        WHERE c.id = (l.value ->> 'company_id')::uuid AND c.team_id = p_team_id
      )
  ) THEN
    RAISE EXCEPTION 'CONNECTION_LIMITS_FOREIGN_COMPANY: the company is not on the team'
      USING ERRCODE = '22023';
  END IF;

  -- Two owners saving at once: the second waits and replaces the first's set.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_team_id::text || p_agent_identity_id::text, 0));

  v_before := public.connection_limit_set(p_team_id, p_agent_identity_id);

  DELETE FROM public.connection_limits cl
  WHERE cl.team_id = p_team_id AND cl.agent_identity_id = p_agent_identity_id;

  INSERT INTO public.connection_limits (team_id, agent_identity_id, company_id, paused, levels, set_by)
  SELECT p_team_id,
         p_agent_identity_id,
         (l.value ->> 'company_id')::uuid,
         coalesce((l.value ->> 'paused')::boolean, false),
         coalesce(l.value -> 'levels', '{}'::jsonb),
         p_actor
  FROM jsonb_array_elements(p_limits) AS l(value)
  WHERE l.value ->> 'company_id' IS NOT NULL
     OR coalesce((l.value ->> 'paused')::boolean, false)
     OR coalesce(l.value -> 'levels', '{}'::jsonb) <> '{}'::jsonb;

  v_after := public.connection_limit_set(p_team_id, p_agent_identity_id);

  IF v_after IS DISTINCT FROM v_before THEN
    INSERT INTO public.connection_limit_changes (team_id, agent_identity_id, changed_by, before, after)
    VALUES (p_team_id, p_agent_identity_id, p_actor, v_before, v_after);
  END IF;

  RETURN v_after;
END;
$$;

REVOKE ALL ON FUNCTION public.set_connection_limits(uuid, uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_connection_limits(uuid, uuid, uuid, jsonb) TO service_role;

-- The limits a key acts under, per company, resolved: paused when either row
-- says so, and the levels of the company's own row, else its team's. Read beside validate_and_increment_api_key on every call,
-- by the same hash and the same grace window. A key without limits answers no
-- rows after one index probe.
CREATE FUNCTION public.connection_limits_for_key(p_key_hash text)
RETURNS TABLE (company_id uuid, paused boolean, levels jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  -- The window runs over both rows before DISTINCT ON keeps one.
  SELECT DISTINCT ON (c.id) c.id, bool_or(cl.paused) OVER (PARTITION BY c.id), cl.levels
  FROM public.api_keys ak
  JOIN public.connection_limits cl ON cl.agent_identity_id = ak.agent_identity_id
  JOIN public.companies c
    ON c.team_id = cl.team_id
   AND (cl.company_id IS NULL OR cl.company_id = c.id)
  WHERE ak.revoked_at IS NULL
    AND (
      ak.key_hash = p_key_hash
      OR (
        ak.previous_key_hash = p_key_hash
        AND ak.previous_key_expires_at IS NOT NULL
        AND ak.previous_key_expires_at > now()
      )
    )
  -- The company's own row before the team's.
  ORDER BY c.id, cl.company_id NULLS LAST;
$$;

REVOKE ALL ON FUNCTION public.connection_limits_for_key(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.connection_limits_for_key(text) TO service_role;

NOTIFY pgrst, 'reload schema';
