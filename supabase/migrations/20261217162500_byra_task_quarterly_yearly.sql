-- Byrå recurring tasks: every quarter and every year, beside weekly and
-- monthly (20261129114731).
-- pg-test: tests/pg/byra-task-quarterly-yearly.pg.test.ts
--
-- WHY
-- ---
-- A firm's core work for a client falls due once a quarter (the quarterly
-- moms) or once a year (the bokslut, the income tax return). A rule could
-- only say a weekday or a day of every month, so that work had no place among
-- the firm's tasks.
--
-- WHAT
-- ----
-- 1. byra_task_rules.month: the month a quarterly or yearly rule falls due
--    in, on its month_day (a shorter month uses its last day, as for a
--    monthly rule). Yearly: 1 to 12. Quarterly: 1 to 3, the first of its four
--    months in a year (2 = February, May, August and November), so one
--    schedule has one spelling. NULL on a weekly or monthly rule.
-- 2. The schedule CHECK takes the two new cadences. Every row there is keeps
--    passing it: month is new, so it is NULL on all of them.
-- 3. byra_task_rules_guard(): month is part of the schedule, so it never
--    changes on a rule, like the other schedule fields. Otherwise the body of
--    20261129114731, unchanged.
-- 4. reschedule_byra_task_rule() takes p_month, last and optional. Otherwise
--    the body of 20261129161947, unchanged.
--
-- ROLLING DEPLOY
-- --------------
-- The migration reaches the database before its code. The code running until
-- then writes weekly and monthly rules without month, which the CHECK takes,
-- and calls reschedule_byra_task_rule with named arguments, which resolve to
-- the new function (p_month defaults to NULL).

-- Wait for the table lock at most 5 s, rather than queue requests behind it.
SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. and 2. The month, and the schedules a rule can have
-- =============================================================================

-- One statement, so the table is never without its schedule check.
ALTER TABLE public.byra_task_rules
  ADD COLUMN month smallint,
  DROP CONSTRAINT byra_task_rules_schedule,
  ADD CONSTRAINT byra_task_rules_schedule CHECK (
    (cadence = 'weekly' AND weekday IS NOT NULL AND weekday BETWEEN 1 AND 7 AND month_day IS NULL AND month IS NULL)
    OR (cadence = 'monthly' AND month_day IS NOT NULL AND month_day BETWEEN 1 AND 31 AND weekday IS NULL AND month IS NULL)
    OR (cadence = 'quarterly' AND month IS NOT NULL AND month BETWEEN 1 AND 3
        AND month_day IS NOT NULL AND month_day BETWEEN 1 AND 31 AND weekday IS NULL)
    OR (cadence = 'yearly' AND month IS NOT NULL AND month BETWEEN 1 AND 12
        AND month_day IS NOT NULL AND month_day BETWEEN 1 AND 31 AND weekday IS NULL)
  );

COMMENT ON COLUMN public.byra_task_rules.month IS
  'Yearly rules: the month it falls due in, 1 = January ... 12 = December. Quarterly rules: the first of its four months in a year, 1 to 3 (2 = February, May, August and November). NULL on a weekly or monthly rule.';
COMMENT ON COLUMN public.byra_task_rules.month_day IS
  'Monthly, quarterly and yearly rules: the day of the month it falls due; a shorter month uses its last day.';

-- =============================================================================
-- 3. The guard: month is part of the schedule
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_task_rules_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- An account's hard delete sets its columns to NULL (ON DELETE SET NULL),
    -- on an ended rule too. Outside a session that alone is let through.
    IF auth.uid() IS NULL
       AND ROW(NEW.team_id, NEW.company_id, NEW.title, NEW.note, NEW.cadence, NEW.weekday, NEW.month_day, NEW.month,
               NEW.starts_on, NEW.ended_on, NEW.created_at)
           IS NOT DISTINCT FROM
           ROW(OLD.team_id, OLD.company_id, OLD.title, OLD.note, OLD.cadence, OLD.weekday, OLD.month_day, OLD.month,
               OLD.starts_on, OLD.ended_on, OLD.created_at)
       AND (NEW.created_by IS NULL OR NEW.created_by IS NOT DISTINCT FROM OLD.created_by)
       AND (NEW.assignee_user_id IS NULL OR NEW.assignee_user_id IS NOT DISTINCT FROM OLD.assignee_user_id) THEN
      RETURN NEW;
    END IF;
    IF OLD.ended_on IS NOT NULL THEN
      RAISE EXCEPTION 'byra_task_rules: an ended rule takes no change'
        USING ERRCODE = '22023';
    END IF;
    IF NEW.team_id IS DISTINCT FROM OLD.team_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.cadence IS DISTINCT FROM OLD.cadence
       OR NEW.weekday IS DISTINCT FROM OLD.weekday
       OR NEW.month_day IS DISTINCT FROM OLD.month_day
       OR NEW.month IS DISTINCT FROM OLD.month
       OR NEW.starts_on IS DISTINCT FROM OLD.starts_on
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'byra_task_rules: the team, client, schedule and start of a rule never change; a new schedule is a new rule'
        USING ERRCODE = '22023';
    END IF;
    -- A rule ends on the day it is ended, whatever date the writer sent.
    IF NEW.ended_on IS NOT NULL THEN
      NEW.ended_on := GREATEST(public.stockholm_today(), NEW.starts_on);
    END IF;
    NEW.updated_at := now();
  ELSE
    IF auth.uid() IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.byra_task_clients(true) r
        WHERE r.team_id = NEW.team_id AND r.company_id = NEW.company_id
      ) THEN
        RAISE EXCEPTION 'new row violates row-level security policy for table "byra_task_rules"'
          USING ERRCODE = '42501';
      END IF;
      -- Written from a session: it starts today, in force, created by the caller.
      NEW.starts_on := public.stockholm_today();
      NEW.ended_on := NULL;
      NEW.created_by := auth.uid();
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.companies c
      JOIN public.teams t ON t.id = c.team_id AND t.kind = 'byra'
      WHERE c.id = NEW.company_id
        AND c.team_id = NEW.team_id
        AND c.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'byra_task_rules: the company is not a client of this byrå team'
        USING ERRCODE = '22023';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
  END IF;

  IF NEW.assignee_user_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id)
     AND NOT EXISTS (
       SELECT 1
       FROM public.team_members tm
       JOIN public.company_members cm
         ON cm.user_id = tm.user_id AND cm.company_id = NEW.company_id AND cm.role NOT IN ('invoicer', 'viewer')
       WHERE tm.team_id = NEW.team_id
         AND tm.user_id = NEW.assignee_user_id
     ) THEN
    RAISE EXCEPTION 'byra_task_rules: the owner is not a member of the team who can write for this client'
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

-- =============================================================================
-- 4. reschedule_byra_task_rule() takes the month
-- =============================================================================

DROP FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid);

CREATE FUNCTION public.reschedule_byra_task_rule(
  p_rule_id uuid,
  p_title text,
  p_note text,
  p_assignee_user_id uuid,
  p_cadence text,
  p_weekday smallint,
  p_month_day smallint,
  p_created_by uuid DEFAULT NULL,
  p_month smallint DEFAULT NULL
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
    (team_id, company_id, title, note, cadence, weekday, month_day, month, assignee_user_id, created_by)
  VALUES
    (v_old.team_id, v_old.company_id, p_title, p_note, p_cadence, p_weekday, p_month_day, p_month, p_assignee_user_id, p_created_by)
  RETURNING id INTO v_new_id;

  RETURN v_new_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid, smallint)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid, smallint)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint, uuid, smallint) IS
  'Gives a byrå recurring task a new schedule: ends the rule today and starts its successor today with the given title, note, owner and schedule, in one transaction. Runs as the caller, so RLS and the guards apply. p_created_by names who rescheduled for a service-role caller; a session records the signed-in user. p_month is the month of a quarterly or yearly schedule. Returns the new rule id.';

NOTIFY pgrst, 'reload schema';
