-- A proposal and a saved fact keep the person they were written for.
--
-- pending_operations.user_id is the person a proposal was staged for, and
-- agent_memory.created_by_user_id the person who saved a fact. Both are written
-- once, at the insert: a session names itself, and the server (service role)
-- names the person it writes for. Colleagues still decide each other's
-- proposals and edit each other's facts, and the name stays as it is.
--
--   * pending_operations: a session already stages in its own name only
--     (pending_operations_chat_insert). The name joins what is frozen at the
--     insert, for every role: enforce_pending_operations_input_frozen is
--     20261117192101's, with user_id added.
--   * agent_memory: the INSERT policy asks for the session's own name, as
--     company_skills_insert does, and a trigger holds the name still after the
--     insert, for every role. One update passes, the foreign key's own: where
--     an auth.users row itself is deleted, as the teardown of a sandbox does,
--     ON DELETE SET NULL clears the name. An account deleted in the app keeps
--     its row, and its facts their author.
--
-- No row is touched.
--
-- lock_timeout: ALTER POLICY and CREATE TRIGGER take a short lock on
-- agent_memory. If a long transaction holds the table, the migration fails
-- after 5 s and is re-run, instead of queueing the requests behind it
-- (precedent 20261211075207).
--
-- pg-test: tests/pg/proposal-and-fact-author.pg.test.ts

CREATE OR REPLACE FUNCTION public.enforce_pending_operations_input_frozen()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.params IS DISTINCT FROM OLD.params THEN
    RAISE EXCEPTION
      'pending_operations.params is frozen after insert (BFL 7 kap. underlag-immutability)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.operation_type IS DISTINCT FROM OLD.operation_type THEN
    RAISE EXCEPTION
      'pending_operations.operation_type is frozen after insert'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.preview_data IS DISTINCT FROM OLD.preview_data THEN
    RAISE EXCEPTION
      'pending_operations.preview_data is frozen after insert'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.operation_number IS DISTINCT FROM OLD.operation_number THEN
    RAISE EXCEPTION
      'pending_operations.operation_number is frozen after insert'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION
      'pending_operations.user_id is frozen after insert'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION public.enforce_agent_memory_author_frozen()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  -- The foreign key's own update, where the author's auth.users row is deleted.
  IF NEW.created_by_user_id IS NULL AND pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION
    'agent_memory.created_by_user_id is frozen after insert'
    USING ERRCODE = 'check_violation';
END;
$function$;

COMMENT ON FUNCTION public.enforce_agent_memory_author_frozen() IS
  'Refuses an UPDATE that gives a saved fact another author (the trigger''s WHEN). The foreign key''s own ON DELETE SET NULL passes.';

REVOKE ALL ON FUNCTION public.enforce_agent_memory_author_frozen() FROM PUBLIC, anon, authenticated, service_role;

DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER POLICY agent_memory_insert ON public.agent_memory
    WITH CHECK (
      company_id IN (SELECT public.user_company_ids())
      AND created_by_user_id = (SELECT auth.uid())
    );

  CREATE OR REPLACE TRIGGER agent_memory_author_frozen
    BEFORE UPDATE OF created_by_user_id ON public.agent_memory
    FOR EACH ROW
    WHEN (NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id)
    EXECUTE FUNCTION public.enforce_agent_memory_author_frozen();
END;
$$;
