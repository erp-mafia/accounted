-- A team's creator is not its admin unless they are a member.
--
-- Two SECURITY DEFINER helpers behind the team RLS policies counted
-- teams.created_by = auth.uid() as membership:
--
--   * user_is_team_admin(uuid) (20260422120000): true for an owner/admin
--     team_members row OR for the team's creator. It gates INSERT, UPDATE and
--     DELETE on team_members and team_invitations, and UPDATE on teams.
--   * user_team_ids() (20260331010000): the teams the caller created UNION the
--     teams the caller is a member of. It gates SELECT on teams, team_members,
--     team_invitations, brands, brand_signup_allowlist, capability_grants and
--     booking_template_library, the btl_* writes, and the team_id a direct
--     companies INSERT may carry.
--
-- created_by never changes and outlives the membership: a creator who is not
-- (or no longer) a member could, from a user session, add themselves to
-- team_members as admin (the INSERT sync then makes them admin of every live
-- company on the team), add themselves as owner on a team with no owner,
-- remove the owner's row, write invitations, rename the team and read the
-- team's rows. Every path that creates a team adds the owner row in the same
-- transaction (ensure_user_team, create_byra_account, the auth callback on
-- the service role), so membership alone says who belongs to a team.
--
-- Both helpers are restated with their signature, language, volatility,
-- SECURITY DEFINER and search_path unchanged; only the bodies change, and
-- they read team_members only. CREATE OR REPLACE keeps each function's
-- privileges as they are (EXECUTE for authenticated and service_role; PUBLIC
-- and anon revoked in 20261026210000), so no GRANT or REVOKE is repeated
-- here. No policy changes: every policy that calls them gets the narrower
-- answer.
--
-- pg-test: covered-by tests/pg/team-admin-requires-membership.pg.test.ts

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
  );
$$;

CREATE OR REPLACE FUNCTION public.user_team_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT tm.team_id FROM public.team_members tm WHERE tm.user_id = auth.uid();
$$;

NOTIFY pgrst, 'reload schema';
