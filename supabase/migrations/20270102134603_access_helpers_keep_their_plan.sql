-- Who the caller is and what they may do, asked with a plan that is kept.
--
-- Nearly every row security policy asks one of the functions below, and so do
-- the posting triggers, for each statement a signed-in person sends and again
-- for each statement inside a trigger. They were written in SQL. Postgres
-- cannot inline a SQL function that is SECURITY DEFINER or sets a search_path:
-- it parses and plans its body anew in every statement that calls it, and that
-- was most of what they cost. current_user_can_write(), which calls a second
-- one, cost more than the write it was asked about.
--
-- PL/pgSQL keeps the plan for as long as the connection lives. So the bodies
-- are the same questions, asked from there. Nothing else changes: the same
-- answers, rights, owner, search_path and volatility, and the same numbers for
-- the planner (cost 100, 1000 rows for a set).
--
-- pg-test: tests/pg/access-helpers.pg.test.ts

CREATE OR REPLACE FUNCTION public.jwt_caller_is_end_user()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path TO 'public'
AS $$
BEGIN
  RETURN coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
    ''
  ) IN ('anon', 'authenticated');
END;
$$;

CREATE OR REPLACE FUNCTION public.user_company_ids()
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN QUERY
    SELECT cm.company_id
    FROM public.company_members cm
    JOIN public.companies c ON c.id = cm.company_id
    WHERE cm.user_id = auth.uid()
      AND cm.role <> 'invoicer'
      AND c.archived_at IS NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.invoicer_company_ids()
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN QUERY
    SELECT cm.company_id
    FROM public.company_members cm
    JOIN public.companies c ON c.id = cm.company_id
    WHERE cm.user_id = auth.uid()
      AND cm.role = 'invoicer'
      AND c.archived_at IS NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.caller_is_company_member(p_company_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path TO 'public'
AS $$
BEGIN
  RETURN p_company_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.user_company_ids() AS c(id) WHERE c.id = p_company_id
  );
END;
$$;

-- The company the caller acts in (20261220171500 has the why): the one the
-- request names, if they are a member of it and it is not archived, and then
-- no other; else the one they have active, else their first.
CREATE OR REPLACE FUNCTION public.current_active_company_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_headers text := current_setting('request.headers', true);
  v_active uuid;
BEGIN
  IF strpos(v_headers, '"x-accounted-company"') > 0 THEN
    -- Compared as text: a value that is not a uuid names no company.
    RETURN (
      SELECT cm.company_id
      FROM public.company_members cm
      JOIN public.companies c
        ON c.id = cm.company_id AND c.archived_at IS NULL
      WHERE cm.user_id = auth.uid()
        AND cm.company_id::text = lower(v_headers::json ->> 'x-accounted-company')
    );
  END IF;

  v_active := (
    SELECT up.active_company_id
    FROM public.user_preferences up
    JOIN public.company_members cm
      ON cm.user_id = up.user_id AND cm.company_id = up.active_company_id
    JOIN public.companies c
      ON c.id = cm.company_id AND c.archived_at IS NULL
    WHERE up.user_id = auth.uid()
  );
  IF v_active IS NOT NULL THEN
    RETURN v_active;
  END IF;

  RETURN (
    SELECT cm.company_id
    FROM public.company_members cm
    JOIN public.companies c
      ON c.id = cm.company_id AND c.archived_at IS NULL
    WHERE cm.user_id = auth.uid()
    ORDER BY cm.created_at ASC
    LIMIT 1
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.caller_can_write_company(p_company_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  -- No archived_at filter here: archived companies are already frozen by the
  -- migration-reset triggers, which must keep producing their own message.
  RETURN p_company_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.user_id = auth.uid()
      AND cm.company_id = p_company_id
      AND cm.role NOT IN ('viewer', 'invoicer')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.current_user_can_write()
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  -- Once, before the lookup: inside it, it would be asked for each membership.
  v_company_id uuid := public.current_active_company_id();
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.user_id = auth.uid()
      AND cm.company_id = v_company_id
      AND cm.role NOT IN ('viewer', 'invoicer')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.user_is_company_admin(p_company_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = auth.uid()
      AND cm.role IN ('owner', 'admin')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.user_team_ids()
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN QUERY
    SELECT tm.team_id FROM public.team_members tm WHERE tm.user_id = auth.uid();
END;
$$;

CREATE OR REPLACE FUNCTION public.user_is_team_admin(p_team_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.team_members tm
    WHERE tm.team_id = p_team_id
      AND tm.user_id = auth.uid()
      AND tm.role IN ('owner', 'admin')
      AND tm.all_companies
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.caller_is_team_owner(p_team_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN p_team_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.team_members tm
    WHERE tm.user_id = auth.uid() AND tm.team_id = p_team_id AND tm.role = 'owner'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.byra_time_teams()
RETURNS TABLE (team_id uuid, manages boolean)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
    SELECT tm.team_id, tm.role IN ('owner', 'admin') AND tm.all_companies
    FROM public.team_members tm
    JOIN public.teams t
      ON t.id = tm.team_id AND t.kind = 'byra'
    WHERE tm.user_id = auth.uid();
END;
$$;

CREATE OR REPLACE FUNCTION public.byra_task_clients_for(p_user_id uuid, p_for_write boolean DEFAULT false)
RETURNS TABLE (team_id uuid, company_id uuid)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
    SELECT tm.team_id, c.id
    FROM public.team_members tm
    JOIN public.teams t
      ON t.id = tm.team_id AND t.kind = 'byra'
    JOIN public.companies c
      ON c.team_id = tm.team_id AND c.archived_at IS NULL
    JOIN public.company_members cm
      ON cm.company_id = c.id AND cm.user_id = tm.user_id
    WHERE tm.user_id = p_user_id
      AND cm.role <> 'invoicer'
      AND (NOT p_for_write OR cm.role <> 'viewer');
END;
$$;

CREATE OR REPLACE FUNCTION public.byra_task_clients(p_for_write boolean DEFAULT false)
RETURNS TABLE (team_id uuid, company_id uuid)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
    SELECT r.team_id, r.company_id
    FROM public.byra_task_clients_for(auth.uid(), p_for_write) r;
END;
$$;
