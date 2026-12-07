-- No team is created from a user session.
--
-- teams_insert (20260331010000) let any signed-in session insert a teams row
-- with created_by = auth.uid(). Since 20261207235000 the team helpers
-- user_team_ids() and user_is_team_admin(uuid) read team_members only, and
-- team_members_insert needs an owner or admin row the new team does not have,
-- so a team made this way is one its creator can never read, rename or join.
-- The policy only let a signed-in user add rows nobody can use.
--
-- No path that creates a team needs the policy: ensure_user_team() and
-- create_byra_account() are SECURITY DEFINER and add the owner row in the same
-- transaction, and the sign-up callback inserts the team and its owner row with
-- the service role. No app code inserts into teams on a user session.
--
-- RLS stays on with teams_select and teams_update; with no INSERT policy, an
-- INSERT from a user session is refused (42501). The trigger
-- enforce_team_kind_ops_only_on_insert stays as it is: it still decides the
-- kind of a team a definer function makes for a signed-in caller. No row is
-- touched.
--
-- RLS reads teams on most requests: wait at most 5 s for the table's lock
-- rather than hold those reads queued behind it.
--
-- pg-test: covered-by tests/pg/teams-insert-policy-dropped.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

DROP POLICY IF EXISTS "teams_insert" ON public.teams;

NOTIFY pgrst, 'reload schema';
