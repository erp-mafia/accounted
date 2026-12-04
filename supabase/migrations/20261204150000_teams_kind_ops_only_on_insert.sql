-- teams.kind is ops-managed on INSERT too.
--
-- 20260826130100 made a kind change ops-only (enforce_team_kind_ops_only,
-- BEFORE UPDATE), but INSERT stayed open: teams_insert only checks
-- created_by = auth.uid(), so a signed-in user could create a team of kind
-- 'byra' straight through the API. What a byrå team is decides the byrå
-- price a client company pays on its own subscription, the multi_user seed
-- (trg_seed_byra_team_multi_user) and the byrå-only doors. Byrå teams are
-- made by Accounted (service role or direct SQL); every user path makes a
-- personal team (ensure_user_team, the auth callback). Same convention as
-- the UPDATE guard: auth.uid() IS NULL is a trusted ops path.
--
-- A new function and trigger: the UPDATE guard is left as it is.
--
-- RLS reads teams on most requests: wait at most 5 s for the table rather
-- than hold the reads queued behind the trigger's lock. CREATE OR REPLACE
-- TRIGGER keeps the migration safe to run again without the ACCESS
-- EXCLUSIVE lock a DROP TRIGGER takes.

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.enforce_team_kind_ops_only_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM 'personal' AND auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION
      'teams.kind is ops-managed; a user can create a personal team only'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER enforce_team_kind_ops_only_on_insert
  BEFORE INSERT ON public.teams
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_team_kind_ops_only_on_insert();
