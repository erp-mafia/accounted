-- companies: the company register's answer is stored by the server only.
--
-- companies.tic_snapshot is what the company register answered about the
-- company, and tic_snapshot_fetched_at is when. The server asks the register
-- and stores the answer with the service role
-- (src/lib/company/registry-snapshot.ts), and what reads it takes it as the
-- register's word. This says the same in the database: a statement run as
-- anon or authenticated that sets either column to something else is refused.
--
-- Keyed on the role that runs the statement, not on the request's claims:
-- reset_company_for_migration is SECURITY DEFINER and copies the answer a
-- company has to the company it is started over as, which the owner does from
-- their session, and it keeps doing so. The function is therefore not
-- SECURITY DEFINER itself: current_user would then be its owner.
--
-- An update that sends the values back unchanged passes. No row is changed.
--
-- Order: the release that stores the answer with the service role is live
-- before this runs.
--
-- CREATE TRIGGER waits for the writes under way on the table and holds back
-- new ones meanwhile. It waits half a second at most, lets go, and tries
-- again a second later (precedent 20261227101633).
--
-- pg-test: tests/pg/company-registry-answer-server-only.pg.test.ts

CREATE OR REPLACE FUNCTION public.company_registry_answer_server_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.tic_snapshot IS NOT NULL OR NEW.tic_snapshot_fetched_at IS NOT NULL THEN
      RAISE EXCEPTION 'companies.tic_snapshot is written by the server only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.tic_snapshot IS DISTINCT FROM OLD.tic_snapshot
     OR NEW.tic_snapshot_fetched_at IS DISTINCT FROM OLD.tic_snapshot_fetched_at THEN
    RAISE EXCEPTION 'companies.tic_snapshot is written by the server only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.companies IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  CREATE OR REPLACE TRIGGER company_registry_answer_server_only
    BEFORE INSERT OR UPDATE OF tic_snapshot, tic_snapshot_fetched_at ON public.companies
    FOR EACH ROW EXECUTE FUNCTION public.company_registry_answer_server_only();
END;
$$;
