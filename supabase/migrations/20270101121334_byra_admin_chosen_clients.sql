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
--      company role admin. Setting a limit also revokes the pending
--      invitations the person sent that give more than it, to the team or to
--      one client they no longer reach, and takes back the team role the
--      signup list promises their address. That role does not stay on an
--      address its person has left either
--      (join_byra_teams_on_confirmed_email).
--   3. Running the byrå means owner, or admin who reaches every company.
--      A limited admin is a member in everything that spans the byrå's
--      clients: user_is_team_admin() (writes to team_members, team_invitations
--      and teams), the whole team's hours and invoicing (byra_time_teams,
--      byra_time_week_totals_for), the records of former clients
--      (byra_client_kyc, client_connect_identities,
--      byra_client_register_checks), the shared skills every client inherits
--      (company_skills) and who may sign up through the byrå
--      (brand_signup_allowlist). Without this a limited admin could lift the
--      limit from their own session, read about a client they are kept out
--      of, or change what an agent is told in its books.
--   4. Only an owner sets or lifts an admin's limit
--      (enforce_team_member_role_transitions), or removes an admin who has one
--      (team_members_delete): invited again, they would reach every client. The
--      team routes, which write on the service role, hold the same rules.
--   5. accept_company_team_transfer(): the person who asked for the company
--      reaches it, also when the team sync leaves them out.
--   6. merge_user_accounts(): two logins of one person in one team keep the
--      limit of the stronger role and only the clients it reaches, so a merge
--      does not lift an admin's limit. Open invitations the retired login
--      sent become the surviving one's.
--   7. What set_team_member_companies() goes by is not the person's own to
--      write: a session cannot change where a membership came from
--      (company_members.source), and an invitation written from a session is
--      the caller's (invited_by).
--
-- No row changes: every owner and admin has all_companies = true today, so
-- every rule about who reaches what answers as before until an owner limits an
-- admin. For every byrå alike: what the signup list promises an address goes
-- with its person (2), and a merge keeps who sent an invitation (6).
--
-- Row level security reads team_members on nearly every request, so a lock on
-- it that waits behind a long transaction would hold up all of them. Every
-- table changed here is locked before the first change, each waited for half a
-- second at most and team_members last, so it is never held while another is
-- waited for (precedent 20261230151021).
--
-- pg-test: tests/pg/byra-admin-chosen-clients.pg.test.ts

-- =============================================================================
-- 1. Only owners always have every company
-- =============================================================================

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE
        public.team_invitations,
        public.company_invitations,
        public.byra_client_kyc,
        public.client_connect_identities,
        public.byra_client_register_checks,
        public.company_skills,
        public.brand_signup_allowlist,
        public.team_members
        IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  ALTER TABLE public.team_members
    DROP CONSTRAINT team_members_managers_all_companies;

  ALTER TABLE public.team_members
    ADD CONSTRAINT team_members_owners_all_companies
    CHECK (all_companies OR role <> 'owner');
END;
$$;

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

  -- Two ways around the limit go with it (a third below, after the rows have
  -- moved). An invitation to the team that the person sent and that
  -- gives more than they now reach: accepted by an address of their own, it
  -- would open every client.
  UPDATE public.team_invitations i SET status = 'revoked'
  WHERE i.team_id = v_member.team_id
    AND i.invited_by = v_member.user_id
    AND i.status = 'pending'
    AND (i.role <> 'member' OR i.company_ids IS NULL OR NOT i.company_ids <@ p_company_ids);

  -- And the role the byrå's signup list promises their address
  -- (join_byra_teams_for_user): a new login with it would join without the
  -- limit. The address stays on the list.
  UPDATE public.brand_signup_allowlist a SET team_role = NULL
  FROM public.brands b, auth.users u
  WHERE b.id = a.brand_id
    AND b.team_id = v_member.team_id
    AND u.id = v_member.user_id
    AND a.email = lower(u.email)
    AND a.team_role IS NOT NULL;

  -- Only team-sourced rows move. A membership someone added directly on a
  -- company (source = 'direct', the company owner among them) stays. Archived
  -- clients go when the limit is set: nobody chose them, and an admin of one
  -- may still download its archive. A chosen client archived later stays.
  DELETE FROM public.company_members cm
  WHERE cm.user_id = v_member.user_id
    AND cm.source = 'team'
    AND cm.company_id <> ALL (p_company_ids)
    AND cm.company_id IN (
      SELECT c.id FROM public.companies c
      WHERE c.team_id = v_member.team_id
        AND (c.archived_at IS NULL OR v_member.all_companies)
    );

  INSERT INTO public.company_members (company_id, user_id, role, source)
  SELECT DISTINCT chosen.id, v_member.user_id,
    CASE WHEN v_member.role = 'admin' THEN 'admin' ELSE 'member' END,
    'team'
  FROM unnest(p_company_ids) AS chosen(id)
  ON CONFLICT (company_id, user_id) DO NOTHING;

  -- The third way around the limit, once the rows say what the person still
  -- reaches: an invitation they sent to one client they no longer do. It makes
  -- whoever accepts it a direct member there, which no later limit removes.
  UPDATE public.company_invitations i SET status = 'revoked'
  FROM public.companies c
  WHERE c.id = i.company_id
    AND c.team_id = v_member.team_id
    AND i.invited_by = v_member.user_id
    AND i.status = 'pending'
    AND NOT EXISTS (
      SELECT 1 FROM public.company_members cm
      WHERE cm.company_id = i.company_id
        AND cm.user_id = v_member.user_id
    );
END;
$$;

COMMENT ON FUNCTION public.set_team_member_companies(uuid, uuid[]) IS
  'Sets which client companies a byrå team member or admin reaches: NULL for '
  'every company (including new ones), else exactly the given team companies. '
  'Refuses an owner. Only team-sourced company_members rows change. No '
  'invitation the person sent stays open beyond the choice, and the signup '
  'list promises their address no team role. No '
  'authorization check of its own: called by the team routes (which check the '
  'caller: an owner for an admin''s row) on the service role. Not callable by '
  'anon or authenticated.';

-- As in 20261103231023, but the role the signup list promises an address goes
-- when its person changes to another one: a new login with the address they left
-- would join with it, whatever the byrå has decided about them since. The
-- address stays on the list, so whoever has it may still sign up.
CREATE OR REPLACE FUNCTION public.join_byra_teams_on_confirmed_email()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    BEGIN
      UPDATE public.brand_signup_allowlist SET team_role = NULL
      WHERE email = lower(OLD.email)
        AND lower(OLD.email) IS DISTINCT FROM lower(NEW.email)
        AND OLD.email_confirmed_at IS NOT NULL
        AND team_role IS NOT NULL;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'join_byra_teams_on_confirmed_email: user %: role left on the earlier address: % (%)',
        NEW.id, SQLERRM, SQLSTATE;
    END;
  END IF;
  BEGIN
    PERFORM public.join_byra_teams_for_user(NEW.id);
  EXCEPTION WHEN OTHERS THEN
    -- Never block a signup or a confirmation over team membership; ops can
    -- still add the member by hand.
    RAISE WARNING 'join_byra_teams_on_confirmed_email: user %: % (%)',
      NEW.id, SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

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

-- The byrå's shared skills: every client inherits them, so they are changed by
-- the people who run it. A client's own skills keep their rule. As in
-- 20261027060817, with all_companies added to the team branch.
ALTER POLICY company_skills_insert ON public.company_skills
  WITH CHECK (
    created_by = (SELECT auth.uid())
    AND (
      (
        company_id IN (SELECT public.user_company_ids())
        AND EXISTS (
          SELECT 1 FROM public.company_members cm
          WHERE cm.company_id = company_skills.company_id
            AND cm.user_id = (SELECT auth.uid())
            AND cm.role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])
        )
      )
      OR EXISTS (
        SELECT 1 FROM public.team_members tm
        WHERE tm.team_id = company_skills.team_id
          AND tm.user_id = (SELECT auth.uid())
          AND tm.role = ANY (ARRAY['owner'::text, 'admin'::text])
          AND tm.all_companies
      )
    )
  );

ALTER POLICY company_skills_update ON public.company_skills
  USING (
    EXISTS (
      SELECT 1 FROM public.company_members cm
      WHERE cm.company_id = company_skills.company_id
        AND cm.user_id = (SELECT auth.uid())
        AND cm.role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])
    )
    OR EXISTS (
      SELECT 1 FROM public.team_members tm
      WHERE tm.team_id = company_skills.team_id
        AND tm.user_id = (SELECT auth.uid())
        AND tm.role = ANY (ARRAY['owner'::text, 'admin'::text])
        AND tm.all_companies
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.company_members cm
      WHERE cm.company_id = company_skills.company_id
        AND cm.user_id = (SELECT auth.uid())
        AND cm.role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])
    )
    OR EXISTS (
      SELECT 1 FROM public.team_members tm
      WHERE tm.team_id = company_skills.team_id
        AND tm.user_id = (SELECT auth.uid())
        AND tm.role = ANY (ARRAY['owner'::text, 'admin'::text])
        AND tm.all_companies
    )
  );

ALTER POLICY company_skills_delete ON public.company_skills
  USING (
    share_status = 'private'::text
    AND (
      EXISTS (
        SELECT 1 FROM public.company_members cm
        WHERE cm.company_id = company_skills.company_id
          AND cm.user_id = (SELECT auth.uid())
          AND cm.role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])
      )
      OR EXISTS (
        SELECT 1 FROM public.team_members tm
        WHERE tm.team_id = company_skills.team_id
          AND tm.user_id = (SELECT auth.uid())
          AND tm.role = ANY (ARRAY['owner'::text, 'admin'::text])
          AND tm.all_companies
      )
    )
  );

-- Who may sign up through the byrå's page: a signup becomes a client of the
-- byrå, so the list is kept by the people who run it. As in 20261103231023
-- (insert) and 20260827120000 (delete), with all_companies added.
ALTER POLICY "brand_signup_allowlist_insert" ON public.brand_signup_allowlist
  WITH CHECK (
    team_role IS NULL
    AND EXISTS (
      SELECT 1
      FROM public.brands b
      JOIN public.team_members tm ON tm.team_id = b.team_id
      WHERE b.id = brand_id
        AND tm.user_id = (SELECT auth.uid())
        AND tm.role IN ('owner', 'admin')
        AND tm.all_companies
    )
  );

ALTER POLICY "brand_signup_allowlist_delete" ON public.brand_signup_allowlist
  USING (
    EXISTS (
      SELECT 1
      FROM public.brands b
      JOIN public.team_members tm ON tm.team_id = b.team_id
      WHERE b.id = brand_id
        AND tm.user_id = (SELECT auth.uid())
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

-- As in 20261230151021, with the last line added.
ALTER POLICY team_members_delete ON public.team_members
  TO authenticated
  USING (
    public.user_is_team_admin(team_id)
    AND EXISTS (SELECT 1 FROM public.teams t WHERE t.id = team_id AND t.kind = 'byra')
    AND (role <> 'owner' OR (public.caller_is_team_owner(team_id) AND user_id <> auth.uid()))
    AND (role <> 'admin' OR all_companies OR public.caller_is_team_owner(team_id))
  );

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

-- =============================================================================
-- 6. Merging two logins does not lift an admin's limit
-- =============================================================================

-- As in 20261223142355; step 0 is new and all_companies in step 2 changes.
-- CREATE OR REPLACE keeps the grants (service role only).
CREATE OR REPLACE FUNCTION public.merge_user_accounts(p_token_hash text, p_into uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_req public.account_merges%ROWTYPE;
  v_state text;
  v_from uuid;
  r record;
  n int;
  v_companies int := 0;
  v_teams int := 0;
  v_employee_logins int := 0;
  v_skatteverket int := 0;
  v_mailboxes int := 0;
  v_whatsapp int := 0;
  v_attest int := 0;
  v_task_rules int := 0;
  v_conversations int := 0;
  v_agent_keys int := 0;
  v_outcome jsonb;
  auth_table text;
BEGIN
  SELECT * INTO v_req FROM public.account_merges WHERE token_hash = p_token_hash FOR UPDATE;
  IF v_req.id IS NULL THEN
    RAISE EXCEPTION 'merge_user_accounts: no such request' USING ERRCODE = 'P0002', DETAIL = 'not_found';
  END IF;

  SELECT s.state INTO v_state FROM public.account_merge_request_state(p_token_hash, p_into) s;
  IF v_state = 'wrong_account' THEN
    RAISE EXCEPTION 'merge_user_accounts: the request belongs to another login'
      USING ERRCODE = '42501', DETAIL = 'wrong_account';
  ELSIF v_state IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'merge_user_accounts: the request cannot be merged (%)', v_state
      USING ERRCODE = '22023', DETAIL = v_state;
  END IF;

  v_from := v_req.from_user_id;

  -- 0. A limited admin whose other login is a member of the same team: the
  --    member's team-sourced rows that give more than the admin has on that
  --    client go before anything is copied. Kept, step 1 would hand them to
  --    the admin, or the role sync in step 2 make the member an admin there.
  --    A membership added directly on a client stays. The team rows are held
  --    first, so a limit set meanwhile waits for the merge.
  PERFORM 1 FROM public.team_members WHERE user_id IN (v_from, p_into) ORDER BY id FOR UPDATE;

  DELETE FROM public.company_members cm
   USING public.companies c, public.team_members weaker, public.team_members stronger
   WHERE c.id = cm.company_id
     AND weaker.team_id = c.team_id
     AND stronger.team_id = c.team_id
     AND ((weaker.user_id = v_from AND stronger.user_id = p_into)
       OR (weaker.user_id = p_into AND stronger.user_id = v_from))
     AND weaker.role = 'member'
     AND stronger.role = 'admin'
     AND NOT stronger.all_companies
     AND cm.user_id = weaker.user_id
     AND cm.source = 'team'
     AND NOT EXISTS (
       SELECT 1 FROM public.company_members reached
        WHERE reached.company_id = cm.company_id
          AND reached.user_id = stronger.user_id
          AND public.account_merge_company_role_rank(reached.role) >= public.account_merge_company_role_rank(cm.role)
     );

  -- 1. Company memberships, copied first: a team membership removed below
  --    takes its team-sourced company rows with it.
  FOR r IN SELECT * FROM public.company_members WHERE user_id = v_from LOOP
    -- The stronger role, and direct when either membership was: a direct
    -- membership outlives the team it came with, so it is never made one
    -- that leaves with the team.
    UPDATE public.company_members mine
       SET role = CASE
                    WHEN public.account_merge_company_role_rank(r.role) > public.account_merge_company_role_rank(mine.role)
                      THEN r.role
                    ELSE mine.role
                  END,
           source = CASE WHEN mine.source = 'direct' OR r.source = 'direct' THEN 'direct' ELSE 'team' END
     WHERE mine.company_id = r.company_id
       AND mine.user_id = p_into
       AND (
         public.account_merge_company_role_rank(r.role) > public.account_merge_company_role_rank(mine.role)
         OR (mine.source = 'team' AND r.source = 'direct')
       );
    IF NOT EXISTS (
      SELECT 1 FROM public.company_members mine WHERE mine.company_id = r.company_id AND mine.user_id = p_into
    ) THEN
      INSERT INTO public.company_members (company_id, user_id, role, invited_by, joined_at, source)
      VALUES (r.company_id, p_into, r.role, r.invited_by, r.joined_at, r.source);
      v_companies := v_companies + 1;
    END IF;
  END LOOP;

  -- 2. Team memberships: the stronger team role with its own reach, and every
  -- company if either had it in the same role. A limited admin's other login
  -- does not make them an admin of every company.
  FOR r IN SELECT * FROM public.team_members WHERE user_id = v_from LOOP
    IF EXISTS (SELECT 1 FROM public.team_members mine WHERE mine.team_id = r.team_id AND mine.user_id = p_into) THEN
      UPDATE public.team_members mine
         SET role = CASE
                      WHEN r.role = 'owner' OR mine.role = 'owner' THEN 'owner'
                      WHEN r.role = 'admin' OR mine.role = 'admin' THEN 'admin'
                      ELSE mine.role
                    END,
             all_companies = CASE
                      WHEN r.role = mine.role THEN mine.all_companies OR r.all_companies
                      WHEN r.role = 'owner' OR (r.role = 'admin' AND mine.role = 'member') THEN r.all_companies
                      ELSE mine.all_companies
                    END
       WHERE mine.team_id = r.team_id AND mine.user_id = p_into;
    ELSE
      INSERT INTO public.team_members (team_id, user_id, role, all_companies, joined_at)
      VALUES (r.team_id, p_into, r.role, r.all_companies, r.joined_at);
      v_teams := v_teams + 1;
    END IF;
  END LOOP;
  DELETE FROM public.team_members WHERE user_id = v_from;
  DELETE FROM public.company_members WHERE user_id = v_from;

  -- 3. The person's own connections.
  -- An employee login: the survivor's own for the same company wins.
  UPDATE public.employee_logins b
     SET revoked_at = now(), revoked_by = p_into
   WHERE b.user_id = v_from AND b.revoked_at IS NULL
     AND EXISTS (
       SELECT 1 FROM public.employee_logins mine
        WHERE mine.company_id = b.company_id AND mine.user_id = p_into AND mine.revoked_at IS NULL
     );
  UPDATE public.employee_logins SET user_id = p_into
   WHERE user_id = v_from AND revoked_at IS NULL;
  GET DIAGNOSTICS v_employee_logins = ROW_COUNT;

  -- Skatteverket tokens: one per login and company; the survivor's wins.
  UPDATE public.skatteverket_tokens b SET user_id = p_into
   WHERE b.user_id = v_from
     AND NOT EXISTS (
       SELECT 1 FROM public.skatteverket_tokens mine
        WHERE mine.user_id = p_into AND mine.company_id IS NOT DISTINCT FROM b.company_id
     );
  GET DIAGNOSTICS v_skatteverket = ROW_COUNT;
  DELETE FROM public.skatteverket_tokens WHERE user_id = v_from;

  UPDATE public.mail_connections SET connected_by = p_into WHERE connected_by = v_from;
  GET DIAGNOSTICS v_mailboxes = ROW_COUNT;

  -- The WhatsApp link: one live link per login; the survivor's wins.
  IF EXISTS (SELECT 1 FROM public.whatsapp_phone_links WHERE user_id = p_into AND revoked_at IS NULL) THEN
    UPDATE public.whatsapp_phone_links SET revoked_at = now()
     WHERE user_id = v_from AND revoked_at IS NULL;
  ELSE
    UPDATE public.whatsapp_phone_links SET user_id = p_into
     WHERE user_id = v_from AND revoked_at IS NULL;
    GET DIAGNOSTICS v_whatsapp = ROW_COUNT;
  END IF;
  DELETE FROM public.whatsapp_link_codes WHERE user_id = v_from;

  -- The remembered payment signer: one per login; the survivor's wins.
  IF EXISTS (SELECT 1 FROM public.payment_signers WHERE user_id = p_into) THEN
    DELETE FROM public.payment_signers WHERE user_id = v_from;
  ELSE
    UPDATE public.payment_signers SET user_id = p_into WHERE user_id = v_from;
  END IF;

  -- Attest limits (one per login, company and scope; the survivor's wins) and
  -- substitutes (a person never substitutes for themselves).
  UPDATE public.company_attest_limits b SET user_id = p_into
   WHERE b.user_id = v_from
     AND NOT EXISTS (
       SELECT 1 FROM public.company_attest_limits mine
        WHERE mine.company_id = b.company_id AND mine.user_id = p_into AND mine.scope = b.scope
     );
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := n;
  DELETE FROM public.company_attest_limits WHERE user_id = v_from;
  DELETE FROM public.company_attest_substitutes
   WHERE (user_id = v_from AND substitute_user_id = p_into)
      OR (user_id = p_into AND substitute_user_id = v_from);
  UPDATE public.company_attest_substitutes SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := v_attest + n;
  UPDATE public.company_attest_substitutes SET substitute_user_id = p_into WHERE substitute_user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_attest := v_attest + n;

  -- Task rules in force follow the person where the survivor may own them
  -- (byra_task_rules_guard: a team member who can write for the client); the
  -- rest are left without an owner, which the task list shows. An ended rule
  -- takes no change and keeps its history.
  UPDATE public.byra_task_rules b SET assignee_user_id = p_into
   WHERE b.assignee_user_id = v_from
     AND b.ended_on IS NULL
     AND EXISTS (
       SELECT 1
         FROM public.team_members tm
         JOIN public.company_members cm
           ON cm.user_id = tm.user_id AND cm.company_id = b.company_id AND cm.role NOT IN ('invoicer', 'viewer')
        WHERE tm.team_id = b.team_id AND tm.user_id = p_into
     );
  GET DIAGNOSTICS v_task_rules = ROW_COUNT;
  UPDATE public.byra_task_rules SET assignee_user_id = NULL
   WHERE assignee_user_id = v_from AND ended_on IS NULL;

  UPDATE public.agent_conversations SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS v_conversations = ROW_COUNT;
  UPDATE public.chat_sessions SET user_id = p_into WHERE user_id = v_from;
  GET DIAGNOSTICS n = ROW_COUNT;
  v_conversations := v_conversations + n;
  UPDATE public.chat_messages SET user_id = p_into WHERE user_id = v_from;
  UPDATE public.company_formations SET user_id = p_into WHERE user_id = v_from;

  -- 4. Agent connections stop: their sponsor is fixed.
  UPDATE public.api_keys SET revoked_at = now() WHERE user_id = v_from AND revoked_at IS NULL;
  GET DIAGNOSTICS v_agent_keys = ROW_COUNT;
  UPDATE public.agent_identities SET revoked_at = now()
   WHERE sponsor_user_id = v_from AND revoked_at IS NULL;
  DELETE FROM public.oauth_client_registrations WHERE user_id = v_from;
  DELETE FROM public.oauth_flows WHERE user_id = v_from;
  DELETE FROM public.provider_otc WHERE user_id = v_from;

  -- 5. The other login's own state, and every way to sign in with it.
  DELETE FROM public.user_preferences      WHERE user_id = v_from;
  DELETE FROM public.notification_settings WHERE user_id = v_from;
  DELETE FROM public.notification_log      WHERE user_id = v_from;
  DELETE FROM public.push_subscriptions    WHERE user_id = v_from;
  DELETE FROM public.notice_dismissals     WHERE user_id = v_from;
  DELETE FROM public.email_change_requests WHERE user_id = v_from;
  DELETE FROM public.idempotency_keys      WHERE user_id = v_from;
  DELETE FROM public.mcp_tasks             WHERE user_id = v_from;
  DELETE FROM public.agent_rate_counters   WHERE user_id = v_from;
  DELETE FROM public.sandbox_seed_attempts WHERE user_id = v_from;

  IF to_regclass('auth.refresh_tokens') IS NOT NULL THEN
    EXECUTE 'DELETE FROM auth.refresh_tokens WHERE user_id = $1' USING v_from::text;
  END IF;
  FOREACH auth_table IN ARRAY ARRAY[
    'auth.sessions', 'auth.mfa_factors', 'auth.flow_state', 'auth.one_time_tokens', 'auth.identities'
  ] LOOP
    IF to_regclass(auth_table) IS NOT NULL THEN
      EXECUTE format('DELETE FROM %s WHERE user_id = $1', auth_table) USING v_from;
    END IF;
  END LOOP;

  -- Open invitations the login sent are the surviving one's from here on: a
  -- limit set on the person takes back what they sent, and finds it by sender.
  UPDATE public.team_invitations SET invited_by = p_into WHERE invited_by = v_from AND status = 'pending';
  UPDATE public.company_invitations SET invited_by = p_into WHERE invited_by = v_from AND status = 'pending';

  -- The address is freed, without the team role the signup list promises it
  -- (join_byra_teams_on_confirmed_email); the name stays with the history the
  -- login made.
  UPDATE public.brand_signup_allowlist a SET team_role = NULL
    FROM auth.users u
   WHERE u.id = v_from AND a.email = lower(u.email) AND a.team_role IS NOT NULL;
  UPDATE public.profiles SET email = NULL, updated_at = now() WHERE id = v_from;
  UPDATE auth.users
     SET email             = NULL,
         email_change      = '',
         raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'has_password'
   WHERE id = v_from;

  -- 6. The record, and no request left open on either login.
  v_outcome := jsonb_build_object(
    'companies', v_companies,
    'teams', v_teams,
    'employee_logins', v_employee_logins,
    'skatteverket_tokens', v_skatteverket,
    'mailboxes', v_mailboxes,
    'whatsapp', v_whatsapp,
    'attest', v_attest,
    'task_rules', v_task_rules,
    'conversations', v_conversations,
    'agent_keys_revoked', v_agent_keys
  );

  UPDATE public.account_merges
     SET status = 'merged', merged_at = now(), outcome = v_outcome, from_email = NULL
   WHERE id = v_req.id;
  UPDATE public.account_merges
     SET status = 'superseded', from_email = NULL
   WHERE status = 'pending' AND (from_user_id IN (v_from, p_into) OR into_user_id = v_from);

  RETURN v_outcome || jsonb_build_object('from_user_id', v_from, 'from_email', v_req.from_email);
END;
$$;

-- =============================================================================
-- 7. Where a membership came from, and who sent an invitation
-- =============================================================================

-- As in 20260902093000, with source added to what never changes from a session.
CREATE OR REPLACE FUNCTION public.enforce_company_member_role_transitions()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  caller_role text;
BEGIN
  -- Service role, SECURITY DEFINER cascades, and direct SQL have no auth context.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- Trigger-cascaded writes come from our own sync triggers
  -- (team_member_sync_role_update), not from a direct user statement.
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;

  -- Who a membership row belongs to is never editable: re-pointing the owner
  -- row's user_id was an admin -> owner takeover.
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'company_members: user_id and company_id are immutable'
      USING ERRCODE = '42501';
  END IF;

  -- Nor where it came from: the team takes back the rows it gave, and only those.
  IF NEW.source IS DISTINCT FROM OLD.source THEN
    RAISE EXCEPTION 'company_members: source is immutable'
      USING ERRCODE = '42501';
  END IF;

  -- Nothing to enforce if the role field isn't changing.
  IF NEW.role IS NOT DISTINCT FROM OLD.role THEN
    RETURN NEW;
  END IF;

  caller_role := public.user_role_in_company(OLD.company_id);

  IF caller_role IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION
      'Only owners can change member roles (your role: %)',
      COALESCE(caller_role, 'none');
  END IF;

  RETURN NEW;
END;
$$;

-- The routes write invitations on the service role and name the sender
-- themselves; a SECURITY DEFINER function runs as its owner. Only a user's own
-- statement is stamped. Revoking gives nobody anything, so it keeps the sender.
CREATE FUNCTION public.invitation_sender_is_the_caller()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.status = 'revoked' THEN
    NEW.invited_by := OLD.invited_by;
  ELSE
    NEW.invited_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.invitation_sender_is_the_caller() IS
  'An invitation written from a user session is the caller''s: '
  'set_team_member_companies() revokes by sender.';

REVOKE ALL ON FUNCTION public.invitation_sender_is_the_caller() FROM PUBLIC, anon;

CREATE TRIGGER company_invitations_sender_is_the_caller
  BEFORE INSERT OR UPDATE ON public.company_invitations
  FOR EACH ROW EXECUTE FUNCTION public.invitation_sender_is_the_caller();

CREATE TRIGGER team_invitations_sender_is_the_caller
  BEFORE INSERT OR UPDATE ON public.team_invitations
  FOR EACH ROW EXECUTE FUNCTION public.invitation_sender_is_the_caller();

NOTIFY pgrst, 'reload schema';
