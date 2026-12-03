-- The agent doors of the byrå's recurring tasks (issue #4166): the access rule
-- of 20261129114731 asked for a named user, and who reschedules a rule.
-- pg-test: tests/pg/byra-task-agent-doors.pg.test.ts
--
-- WHY
-- ---
-- The MCP tools and the v1 routes run on the service role, where RLS does not
-- apply. They ask the database which clients the key's user reaches instead
-- of restating the rule in code, so the rule keeps its one home here.
--
-- WHAT
-- ----
-- 1. byra_task_clients_for(user, for_write): the (byrå team, client company)
--    pairs a given user reaches, the body byra_task_clients() had. Service
--    role only: it answers for any user.
-- 2. byra_task_clients(for_write) reads it for auth.uid(), so the policies of
--    byra_task_rules and byra_task_completions answer exactly as before.
-- 3. reschedule_byra_task_rule() takes who reschedules (p_created_by, last
--    and optional): a rule an agent reschedules names the key's user as its
--    successor's creator. In a session the guard still records the signed-in
--    user, whatever is sent. A call without the argument (the dashboard's)
--    resolves to the same function. It also refuses an ended rule itself:
--    outside a session the guard lets an update through that changes
--    nothing, so on the service role a second reschedule of a rule ended
--    today (two calls at once, or one after the dashboard's) would otherwise
--    start a second successor.
--
-- ROLLING DEPLOY
-- --------------
--   * new database, old code: the old code calls reschedule_byra_task_rule
--     with seven named arguments, which the new function takes (the eighth
--     defaults to NULL); byra_task_clients() answers as before.
--   * new code, old database: the doors call byra_task_clients_for, which is
--     missing, and answer a retryable 503; a reschedule that names its
--     creator falls back to the seven-argument call.

-- =============================================================================
-- 1. byra_task_clients_for()
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_task_clients_for(p_user_id uuid, p_for_write boolean DEFAULT false)
RETURNS TABLE (team_id uuid, company_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT tm.team_id, c.id
  FROM public.team_members tm
  JOIN public.teams t
    ON t.id = tm.team_id AND t.kind = 'byra'
  JOIN public.companies c
    ON c.team_id = tm.team_id AND c.archived_at IS NULL
  JOIN public.company_members cm
    ON cm.company_id = c.id AND cm.user_id = tm.user_id
  WHERE tm.user_id = p_user_id
    AND cm.role <> 'invoicer'
    AND (NOT p_for_write OR cm.role <> 'viewer');
$$;

REVOKE EXECUTE ON FUNCTION public.byra_task_clients_for(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.byra_task_clients_for(uuid, boolean) TO service_role;

COMMENT ON FUNCTION public.byra_task_clients_for(uuid, boolean) IS
  'The (byrå team, client company) pairs whose recurring tasks a user reaches: a member of the byrå team and of the client company (company_members). With p_for_write, a viewer membership is left out. The one home of the rule: byra_task_clients() reads it for the caller, the service-role doors (MCP, v1) for the key''s user. Service role only.';

-- =============================================================================
-- 2. byra_task_clients() reads it for the caller
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_task_clients(p_for_write boolean DEFAULT false)
RETURNS TABLE (team_id uuid, company_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT r.team_id, r.company_id
  FROM public.byra_task_clients_for((SELECT auth.uid()), p_for_write) r;
$$;

-- =============================================================================
-- 3. reschedule_byra_task_rule() takes who reschedules
-- =============================================================================

DROP FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint);

CREATE FUNCTION public.reschedule_byra_task_rule(
  p_rule_id uuid,
  p_title text,
  p_note text,
  p_assignee_user_id uuid,
  p_cadence text,
  p_weekday smallint,
  p_month_day smallint,
  p_created_by uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_old public.byra_task_rules%ROWTYPE;
  v_new_id uuid;
BEGIN
  SELECT * INTO v_old
  FROM public.byra_task_rules
  WHERE id = p_rule_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'reschedule_byra_task_rule: rule not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- Read under the row lock: a rule ended meanwhile, today included, has its successor already.
  IF v_old.ended_on IS NOT NULL THEN
    RAISE EXCEPTION 'reschedule_byra_task_rule: an ended rule takes no change'
      USING ERRCODE = '22023';
  END IF;

  -- Ends today (the guard sets the day); the successor starts today.
  UPDATE public.byra_task_rules
  SET ended_on = public.stockholm_today()
  WHERE id = v_old.id;

  -- created_by: in a session the guard writes the signed-in user instead.
  INSERT INTO public.byra_task_rules
    (team_id, company_id, title, note, cadence, weekday, month_day, assignee_user_id, created_by)
  VALUES
    (v_old.team_id, v_old.company_id, p_title, p_note, p_cadence, p_weekday, p_month_day, p_assignee_user_id, p_created_by)
  RETURNING id INTO v_new_id;

  RETURN v_new_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid) IS
  'Gives a byrå recurring task a new schedule: ends the rule today and starts its successor today with the given title, note, owner and schedule, in one transaction. Runs as the caller, so RLS and the guards apply. p_created_by names who rescheduled for a service-role caller; a session records the signed-in user. Returns the new rule id.';

NOTIFY pgrst, 'reload schema';
