-- Removing a member follows one rule, in the app and in the database.
--
-- The app removes a member through two routes, which write on the service role
-- and hold the rule themselves. The DELETE policies, which apply to a user's
-- own session, now say the same:
--
--   * a company (/api/company/members/[id]): an owner or an admin removes a
--     member. Not the owner's row, not one's own, and not a row that came from
--     the team, which goes when the person leaves the team;
--   * a team (/api/team/members/[id]): in a byrå team an owner or an admin
--     removes a member, or leaves. Only an owner removes an owner, and never
--     the last one. A personal team has one owner and nobody to remove.
--
-- Everything else that removes these rows runs as the owner of the tables or
-- as the service role, which the policies do not apply to: the routes, the
-- clean-up after a company that could not be made, set_team_member_companies(),
-- merge_user_accounts(), anonymize_user_account(), the sandbox clean-up, the
-- trigger that takes a former team member out of the team's companies, and the
-- cascades from companies, teams and auth.users. No row is touched.
--
-- Changing a policy locks its table for a moment, and row level security reads
-- both tables on nearly every request. Both locks are taken before the first
-- change, and each is waited for half a second at most (precedent
-- 20261213121740).
--
-- pg-test: tests/pg/member-removal-rule.pg.test.ts

-- SECURITY DEFINER: a policy on team_members cannot read team_members itself.
-- It answers for the caller's own team only.
CREATE FUNCTION public.caller_may_remove_team_owner(p_team_id uuid, p_owner_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.caller_is_team_owner(p_team_id) AND EXISTS (
    SELECT 1 FROM public.team_members tm
    WHERE tm.team_id = p_team_id AND tm.role = 'owner' AND tm.user_id <> p_owner_user_id
  );
$$;

COMMENT ON FUNCTION public.caller_may_remove_team_owner(uuid, uuid) IS
  'True when the caller owns the team and it keeps an owner without this one. Read by team_members_delete.';

REVOKE ALL ON FUNCTION public.caller_may_remove_team_owner(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.caller_may_remove_team_owner(uuid, uuid) TO authenticated, service_role;

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.company_members, public.team_members IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  ALTER POLICY company_members_delete ON public.company_members
    TO authenticated
    USING (
      public.user_is_company_admin(company_id)
      AND role <> 'owner'
      AND source <> 'team'
      AND user_id <> auth.uid()
    );

  ALTER POLICY team_members_delete ON public.team_members
    TO authenticated
    USING (
      public.user_is_team_admin(team_id)
      AND EXISTS (SELECT 1 FROM public.teams t WHERE t.id = team_id AND t.kind = 'byra')
      AND (role <> 'owner' OR public.caller_may_remove_team_owner(team_id, user_id))
    );
END;
$$;
