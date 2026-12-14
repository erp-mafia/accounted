-- Members are added by the server's own paths.
--
-- A row in company_members or team_members says who belongs to a company or a
-- team. The server adds every one of them:
--
--   * with the service role: an accepted invitation, and the sign-up callback;
--   * in a SECURITY DEFINER function, which runs as the owner of the tables:
--     the functions that make a company or a team, that reset a company for a
--     migration, that let a person into their byrå's team, and that give a
--     team's members the team's companies.
--
-- No app code inserts into either table on a user session, so the two INSERT
-- policies go, and with them the INSERT privilege of the two roles a session
-- runs as. Who reads, changes and removes a member is as before, the triggers
-- on the tables stay as they are, and no row is touched.
--
-- DROP POLICY locks its table for a moment, and row level security reads both
-- tables on nearly every request. Both locks are taken before the first
-- change, and each is waited for half a second at most: when one of the tables
-- is taken, the migration lets go of both and tries again a second later, so
-- that no request waits long behind it (precedent 20261211062140).
--
-- pg-test: tests/pg/members-added-by-the-server.pg.test.ts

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

  DROP POLICY IF EXISTS company_members_insert ON public.company_members;
  DROP POLICY IF EXISTS team_members_insert ON public.team_members;
END;
$$;

REVOKE INSERT ON TABLE public.company_members, public.team_members FROM anon, authenticated;
