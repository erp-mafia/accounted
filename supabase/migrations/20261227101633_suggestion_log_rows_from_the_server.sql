-- Decision rows are written by the server.
--
-- A row in suggestion_log says what was suggested on a bank line, an underlag
-- or a staged operation, and what was decided. Every one of them is inserted
-- by the server with the service role, after the booking, registration or
-- deletion it describes went through (src/lib/suggestion-log/write.ts).
--
-- No app code inserts on a user session, so the INSERT policy goes, and with
-- it the INSERT privilege of the roles a session runs as. Who reads the rows
-- is as before, the triggers on the table stay as they are, and no row is
-- touched.
--
-- Order: the release whose code writes with the service role is live before
-- this runs. Code from before it writes on the user's session, and a decision
-- it cannot write is lost: recording never fails the booking.
--
-- DROP POLICY locks the table for a moment. The lock is waited for half a
-- second at most: when the table is taken, the migration lets go and tries
-- again a second later, so that no booking waits long behind it (precedent
-- 20261213121740).
--
-- pg-test: tests/pg/suggestion-log.pg.test.ts

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.suggestion_log IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  DROP POLICY IF EXISTS "insert own suggestion_log" ON public.suggestion_log;
END;
$$;

REVOKE INSERT ON TABLE public.suggestion_log FROM anon, authenticated;
