-- Migration: a byrå admin can be limited to chosen client companies
--
-- 20261028110000 let a byrå limit a member to chosen client companies and kept
-- owners and admins on every company. Two people who run a byrå together both
-- need the admin role for their own clients, and one client may be for only
-- one of them. The choice now covers admins too; owners still reach every
-- company.
--
--   1. The CHECK and the promotion trigger hold for owners alone. A limited
--      member who becomes admin keeps the chosen companies.
--   2. set_team_member_companies() takes an admin, whose rows carry the
--      company role admin.
--   3. Running the byrå means owner, or admin who reaches every company.
--      A limited admin is a member in everything that spans the byrå's
--      clients: user_is_team_admin() (writes to team_members, team_invitations
--      and teams), the whole team's hours and invoicing (byra_time_teams,
--      byra_time_week_totals_for), and the records of former clients
--      (byra_client_kyc, client_connect_identities,
--      byra_client_register_checks). Without this a limited admin could lift
--      the limit from their own session, or read about a client they are kept
--      out of.
--   4. Only an owner sets or lifts an admin's limit
--      (enforce_team_member_role_transitions). The team routes, which write on
--      the service role, hold the same rule.
--   5. accept_company_team_transfer(): the person who asked for the company
--      reaches it, also when the team sync leaves them out.
--
-- No row changes: every owner and admin has all_companies = true today, so
-- every rule answers as before until an owner limits an admin.
--
-- pg-test: tests/pg/byra-admin-chosen-clients.pg.test.ts

-- =============================================================================
-- 1. Only owners always have every company
-- =============================================================================

ALTER TABLE public.team_members
  DROP CONSTRAINT team_members_managers_all_companies;

ALTER TABLE public.team_members
  ADD CONSTRAINT team_members_owners_all_companies
  CHECK (all_companies OR role <> 'owner');

COMMENT ON COLUMN public.team_members.all_companies IS
  'true: the person reaches every client company of the team, including new '
  'ones (team sync). false: only the companies granted through '
  'set_team_member_companies() and the ones they bring in. Always true for '
  'owners. An admin with false runs the companies they reach, not the byrå.';

-- Keeps its name from 20261028110000; "managers" are the owners now.
CREATE OR REPLACE FUNCTION public.team_member_managers_all_companies()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.role = 'owner' THEN
    NEW.all_companies := true;
  END IF;
  RETURN NEW;
END;
$$;

-- =============================================================================
-- 2. set_team_member_companies(): members and admins
-- =============================================================================

-- As in 20261028110000, but only an owner is refused, and the rows carry the
-- company role the team sync gives the person's team role.
CREATE OR REPLACE FUNCTION public.set_team_member_companies(
  p_team_member_id uuid,
  p_company_ids uuid[]
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_member public.team_members%ROWTYPE;
BEGIN
  SELECT * INTO v_member
  FROM public.team_members
  WHERE id = p_team_member_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'set_team_member_companies: team member not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- NULL: every company again. The AFTER UPDATE sync adds the missing rows.
  IF p_company_ids IS NULL THEN
    UPDATE public.team_members SET all_companies = true
    WHERE id = v_member.id AND NOT all_companies;
    RETURN;
  END IF;

  IF v_member.role = 'owner' THEN
    RAISE EXCEPTION 'set_team_member_companies: owners have every company'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM unnest(p_company_ids) AS chosen(id)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.companies c
      WHERE c.id = chosen.id
        AND c.team_id = v_member.team_id
        AND c.archived_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'set_team_member_companies: company is not a client of this team'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.team_members SET all_companies = false
  WHERE id = v_member.id AND all_companies;

  -- Only team-sourced rows move. A membership someone added directly on a
  -- company (source = 'direct', the company owner among them) stays.
  DELETE FROM public.company_members cm
  WHERE cm.user_id = v_member.user_id
    AND cm.source = 'team'
    AND cm.company_id <> ALL (p_company_ids)
    AND cm.company_id IN (
      SELECT c.id FROM public.companies c
      WHERE c.team_id = v_member.team_id
        AND c.archived_at IS NULL
    );

  INSERT INTO public.company_members (company_id, user_id, role, source)
  SELECT DISTINCT chosen.id, v_member.user_id,
    CASE WHEN v_member.role = 'admin' THEN 'admin' ELSE 'member' END,
    'team'
  FROM unnest(p_company_ids) AS chosen(id)
  ON CONFLICT (company_id, user_id) DO NOTHING;
END;
$$;

COMMENT ON FUNCTION public.set_team_member_companies(uuid, uuid[]) IS
  'Sets which client companies a byrå team member or admin reaches: NULL for '
  'every company (including new ones), else exactly the given team companies. '
  'Refuses an owner. Only team-sourced company_members rows change. No '
  'authorization check of its own: called by the team routes (which check the '
  'caller: an owner for an admin''s row) on the service role. Not callable by '
  'anon or authenticated.';

-- =============================================================================
-- 3. Running the byrå: owner, or admin who reaches every company
-- =============================================================================

-- Signature, language, volatility, SECURITY DEFINER and search_path as in
-- 20261207235000; CREATE OR REPLACE keeps the grants.
CREATE OR REPLACE FUNCTION public.user_is_team_admin(p_team_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.team_members tm
    WHERE tm.team_id = p_team_id
      AND tm.user_id = auth.uid()
      AND tm.role IN ('owner', 'admin')
      AND tm.all_companies
  );
$$;

COMMENT ON FUNCTION public.user_is_team_admin(uuid) IS
  'Whether the caller runs the team: its owner, or an admin who reaches every '
  'company of it. An admin limited to chosen companies answers false.';

CREATE OR REPLACE FUNCTION public.byra_time_teams()
RETURNS TABLE (team_id uuid, manages boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT tm.team_id, tm.role IN ('owner', 'admin') AND tm.all_companies
  FROM public.team_members tm
  JOIN public.teams t
    ON t.id = tm.team_id AND t.kind = 'byra'
  WHERE tm.user_id = (SELECT auth.uid());
$$;

COMMENT ON FUNCTION public.byra_time_teams() IS
  'The byrå teams the caller is in, and whether they run them (owner, or admin who reaches every client): the RLS rule of byra_time_entries, byra_time_weeks and the invoicing of hours.';

-- As in 20261223170000; only `manages` changes.
CREATE OR REPLACE FUNCTION public.byra_time_week_totals_for(p_user_id uuid, p_from date, p_to date)
RETURNS TABLE (
  team_id         uuid,
  user_id         uuid,
  week_start      date,
  worked_hours    numeric,
  billable_hours  numeric,
  internal_hours  numeric,
  absence_hours   numeric,
  locked_at       timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH reach AS (
    SELECT tm.team_id, tm.role IN ('owner', 'admin') AND tm.all_companies AS manages
    FROM public.team_members tm
    JOIN public.teams t ON t.id = tm.team_id AND t.kind = 'byra'
    WHERE tm.user_id = p_user_id
  ),
  sums AS (
    SELECT e.team_id, e.user_id, date_trunc('week', e.worked_on)::date AS week_start,
           COALESCE(sum(e.hours) FILTER (WHERE e.kind <> 'absence'), 0) AS worked_hours,
           sum(e.billable_hours) AS billable_hours,
           COALESCE(sum(e.hours) FILTER (WHERE e.kind = 'internal'), 0) AS internal_hours,
           COALESCE(sum(e.hours) FILTER (WHERE e.kind = 'absence'), 0) AS absence_hours
    FROM public.byra_time_entries e
    JOIN reach r ON r.team_id = e.team_id
    WHERE e.user_id IS NOT NULL
      AND (r.manages OR e.user_id = p_user_id)
      AND e.worked_on >= date_trunc('week', p_from)::date
      AND e.worked_on < date_trunc('week', p_to)::date + 7
    GROUP BY 1, 2, 3
  ),
  locks AS (
    SELECT w.team_id, w.user_id, w.week_start, w.locked_at
    FROM public.byra_time_weeks w
    JOIN reach r ON r.team_id = w.team_id
    WHERE (r.manages OR w.user_id = p_user_id)
      AND w.week_start >= date_trunc('week', p_from)::date
      AND w.week_start <= p_to
  )
  SELECT team_id, user_id, week_start,
         COALESCE(s.worked_hours, 0), COALESCE(s.billable_hours, 0),
         COALESCE(s.internal_hours, 0), COALESCE(s.absence_hours, 0), l.locked_at
  FROM sums s
  FULL JOIN locks l USING (team_id, user_id, week_start);
$$;

COMMENT ON FUNCTION public.byra_time_week_totals_for(uuid, date, date) IS
  'Hours per person and week of the byrå teams a user is in, for the weeks from..to touches: the whole team for an owner or an admin who reaches every client, the user alone otherwise. A week''s sums only: which client, day or activity is never in the answer. The one home of the rule: byra_time_week_totals() reads it for the caller, the service-role doors (MCP, v1) for the key''s user. Service role only.';

-- The records of former clients: read by the people who run the byrå. A client
-- company a limited admin reaches is read through the client policies as before.
ALTER POLICY byra_client_kyc_select_team_admin ON public.byra_client_kyc
  USING (
    team_id IN (
      SELECT tm.team_id
      FROM public.team_members tm
      WHERE tm.user_id = (SELECT auth.uid())
        AND tm.role IN ('owner', 'admin')
        AND tm.all_companies
    )
  );

ALTER POLICY client_connect_identities_select_team_admin ON public.client_connect_identities
  USING (
    team_id IN (
      SELECT tm.team_id
      FROM public.team_members tm
      WHERE tm.user_id = (SELECT auth.uid())
        AND tm.role IN ('owner', 'admin')
        AND tm.all_companies
    )
  );

ALTER POLICY byra_client_register_checks_select_team_admin ON public.byra_client_register_checks
  USING (
    team_id IN (
      SELECT tm.team_id
      FROM public.team_members tm
      WHERE tm.user_id = (SELECT auth.uid())
        AND tm.role IN ('owner', 'admin')
        AND tm.all_companies
    )
  );

-- =============================================================================
-- 4. Only an owner sets or lifts an admin's limit
-- =============================================================================

-- As in 20260902093000, with the last check added.
CREATE OR REPLACE FUNCTION public.enforce_team_member_role_transitions()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.role = 'owner'
       AND NOT public.caller_is_team_owner(NEW.team_id)
       AND NOT (
         NEW.user_id = auth.uid()
         AND NOT EXISTS (
           SELECT 1 FROM public.team_members tm
           WHERE tm.team_id = NEW.team_id AND tm.role = 'owner'
         )
       ) THEN
      RAISE EXCEPTION 'team_members: only a team owner can add another owner'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.team_id IS DISTINCT FROM OLD.team_id THEN
    RAISE EXCEPTION 'team_members: user_id and team_id are immutable'
      USING ERRCODE = '42501';
  END IF;

  -- Team admins keep the pre-existing ability to move members between the
  -- non-owner roles; anything touching 'owner' needs a team owner.
  IF NEW.role IS DISTINCT FROM OLD.role
     AND NOT public.caller_is_team_owner(OLD.team_id)
     AND NOT (
       public.user_is_team_admin(OLD.team_id)
       AND OLD.role <> 'owner' AND NEW.role <> 'owner'
     ) THEN
    RAISE EXCEPTION 'team_members: only a team owner can grant or remove the owner role'
      USING ERRCODE = '42501';
  END IF;

  -- The role as well as the limit of a limited admin: demoted, opened as a
  -- member and promoted again would lift it in three steps.
  IF ((OLD.role = 'admin' AND NOT OLD.all_companies
       AND (NEW.role IS DISTINCT FROM OLD.role OR NEW.all_companies))
      OR (NEW.role = 'admin' AND NEW.all_companies IS DISTINCT FROM OLD.all_companies))
     AND NOT public.caller_is_team_owner(OLD.team_id) THEN
    RAISE EXCEPTION 'team_members: only a team owner can change which companies an admin reaches'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

-- =============================================================================
-- 5. A company taken in reaches the person who asked for it
-- =============================================================================

-- As in 20261129233000, with the insert after the team sync added.
CREATE OR REPLACE FUNCTION public.accept_company_team_transfer(
  p_request_id uuid,
  p_user_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_request public.company_team_transfer_requests%ROWTYPE;
  v_company public.companies%ROWTYPE;
BEGIN
  SELECT * INTO v_request
  FROM public.company_team_transfer_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'accept_company_team_transfer: request not found'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'accept_company_team_transfer: request is no longer pending'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_company
  FROM public.companies
  WHERE id = v_request.company_id
  FOR UPDATE;

  IF NOT FOUND OR v_company.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'accept_company_team_transfer: company not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- Only the owner moves the company, the rule enforce_company_owner_only_columns
  -- holds for a user's own session.
  IF NOT EXISTS (
    SELECT 1 FROM public.company_members cm
    WHERE cm.company_id = v_company.id
      AND cm.user_id = p_user_id
      AND cm.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: only the company owner can accept'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.teams t
    WHERE t.id = v_request.team_id AND t.kind = 'byra'
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: the team is not a byrå'
      USING ERRCODE = '22023';
  END IF;

  -- A client of another byrå is that byrå's; it is not taken from here.
  IF v_company.team_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.teams t
    WHERE t.id = v_company.team_id AND t.kind = 'byra'
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: the company is already a byrå client'
      USING ERRCODE = '22023';
  END IF;

  -- The person who asked must still run the byrå.
  IF NOT EXISTS (
    SELECT 1 FROM public.team_members tm
    WHERE tm.team_id = v_request.team_id
      AND tm.user_id = v_request.requested_by
      AND tm.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'accept_company_team_transfer: the person who asked no longer runs the byrå'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.companies
  SET team_id = v_request.team_id
  WHERE id = v_company.id;

  PERFORM public.sync_team_to_company(v_company.id, v_request.team_id);

  -- The sync adds the people who reach every client. An admin limited to chosen
  -- clients who asked for this one reaches it too.
  INSERT INTO public.company_members (company_id, user_id, role, source)
  VALUES (v_company.id, v_request.requested_by, 'admin', 'team')
  ON CONFLICT (company_id, user_id) DO NOTHING;

  UPDATE public.company_team_transfer_requests
  SET status = 'accepted', decided_by = p_user_id, decided_at = now()
  WHERE id = v_request.id;

  RETURN v_request.team_id;
END;
$$;

NOTIFY pgrst, 'reload schema';
