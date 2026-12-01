-- Byrå recurring tasks: a firm's recurring work per client company, who owns
-- it, and who ticked each occurrence done (issue #4152).
-- pg-test: tests/pg/byra-recurring-tasks.pg.test.ts
--
-- WHY
-- ---
-- An accounting firm keeps its recurring client work (the supplier ledger
-- every Thursday, payslips on the 15th) on a board outside Accounted, copied
-- into the week's overview by an automation every Monday. The byrå cockpit had
-- no place for it.
--
-- WHAT
-- ----
-- 1. byra_task_rules: one recurring task of a byrå team for one of its client
--    companies: a title, an optional note, weekly on an ISO weekday
--    (1 = Monday) or monthly on a day of the month (a shorter month uses its
--    last day), the team member who owns it, and the days it is in force:
--    from starts_on, and up to the day before ended_on once it is removed or
--    rescheduled. The occurrences are computed from the rule in the app
--    (src/lib/byra/tasks/schedule.ts, the one home of the schedule rule);
--    nothing copies them into rows.
-- 2. byra_task_completions: one row per ticked occurrence (rule, due date),
--    with who ticked it and when. Undoing a tick deletes the row.
-- 3. byra_task_clients(for_write): the (team, client) pairs the caller
--    reaches, the access rule of both tables: a member of that byrå team AND
--    a member of that client company (company_members stays the one access
--    boundary). A member limited to chosen clients (team_members.all_companies
--    = false, set_team_member_companies) reaches only those; the client's own
--    users outside the byrå team reach nothing. Writing also leaves out a
--    viewer membership, as everywhere else. Set-based, so a policy reads the
--    pairs once per statement instead of once per row.
-- 4. reschedule_byra_task_rule(): a new schedule is a new rule. It ends the
--    rule today and starts its successor today in one transaction, so the
--    weeks before keep the occurrences (and the ticks) they had.
-- 5. Guards (BEFORE triggers):
--    - a rule's team, client, schedule and start never change, and an ended
--      rule takes no change at all; only an account's hard delete may set
--      created_by or the owner to NULL (ON DELETE SET NULL);
--    - a rule ends on the day it is ended (ended_on is set to today), and one
--      written from a session starts today;
--    - the client is a live client company of the rule's byrå team;
--    - the owner, when set or changed, is a member of the team who can write
--      for the client;
--    - created_by and done_by are the signed-in caller and done_at is now(),
--      so who and when cannot be written for someone else;
--    - a completion takes its team and client from its rule.
--    No DELETE policy on rules: a rule is ended, never deleted.
--
-- ROLLING DEPLOY
-- --------------
-- New tables and functions only. Code running before this migration reads a
-- missing table (42P01 / PGRST205) as no tasks and answers a write with a
-- retryable 503.

-- The foreign keys take a short lock on companies and teams: fail the job and
-- retry rather than queue requests behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. public.byra_task_rules
-- =============================================================================

CREATE TABLE public.byra_task_rules (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id           uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id        uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  title             text NOT NULL,
  note              text,
  cadence           text NOT NULL,
  weekday           smallint,
  month_day         smallint,
  assignee_user_id  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  starts_on         date NOT NULL DEFAULT public.stockholm_today(),
  ended_on          date,
  created_by        uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_task_rules_title
    CHECK (title = btrim(title) AND char_length(title) BETWEEN 1 AND 200),
  CONSTRAINT byra_task_rules_note
    CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 2000),
  CONSTRAINT byra_task_rules_schedule CHECK (
    (cadence = 'weekly' AND weekday IS NOT NULL AND weekday BETWEEN 1 AND 7 AND month_day IS NULL)
    OR (cadence = 'monthly' AND month_day IS NOT NULL AND month_day BETWEEN 1 AND 31 AND weekday IS NULL)
  ),
  CONSTRAINT byra_task_rules_in_force CHECK (ended_on IS NULL OR ended_on >= starts_on)
);

COMMENT ON TABLE public.byra_task_rules IS
  'A recurring task of a byrå team for one of its client companies: title, note, schedule, owner and the days it is in force. Occurrences are computed in the app (src/lib/byra/tasks/schedule.ts); ticks live in byra_task_completions. Ended, never deleted.';
COMMENT ON COLUMN public.byra_task_rules.weekday IS
  'Weekly rules: the ISO weekday it falls due, 1 = Monday ... 7 = Sunday.';
COMMENT ON COLUMN public.byra_task_rules.month_day IS
  'Monthly rules: the day of the month it falls due; a shorter month uses its last day.';
COMMENT ON COLUMN public.byra_task_rules.assignee_user_id IS
  'The team member who owns the task. Set or changed only to a member of the team who can write for the client; one who later loses the client or leaves the team shows as no owner.';
COMMENT ON COLUMN public.byra_task_rules.ended_on IS
  'The first day without the rule: set to today when it is removed or rescheduled. NULL while it is in force.';

CREATE INDEX idx_byra_task_rules_team ON public.byra_task_rules (team_id, company_id);
CREATE INDEX idx_byra_task_rules_company ON public.byra_task_rules (company_id);
CREATE INDEX idx_byra_task_rules_assignee
  ON public.byra_task_rules (assignee_user_id)
  WHERE assignee_user_id IS NOT NULL;
CREATE INDEX idx_byra_task_rules_created_by
  ON public.byra_task_rules (created_by)
  WHERE created_by IS NOT NULL;

-- =============================================================================
-- 2. public.byra_task_completions
-- =============================================================================

CREATE TABLE public.byra_task_completions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id          uuid NOT NULL REFERENCES public.byra_task_rules(id) ON DELETE CASCADE,
  team_id          uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id       uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  occurrence_date  date NOT NULL,
  done_by          uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  done_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_task_completions_once UNIQUE (rule_id, occurrence_date)
);

COMMENT ON TABLE public.byra_task_completions IS
  'A ticked occurrence of a byrå recurring task (rule, due date): who ticked it and when. Team and client are copied from the rule. Undoing the tick deletes the row.';

CREATE INDEX idx_byra_task_completions_team_date
  ON public.byra_task_completions (team_id, occurrence_date);
CREATE INDEX idx_byra_task_completions_company ON public.byra_task_completions (company_id);
CREATE INDEX idx_byra_task_completions_done_by
  ON public.byra_task_completions (done_by)
  WHERE done_by IS NOT NULL;

-- =============================================================================
-- 3. The access rule
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_task_clients(p_for_write boolean DEFAULT false)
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
  WHERE tm.user_id = (SELECT auth.uid())
    AND cm.role <> 'invoicer'
    AND (NOT p_for_write OR cm.role <> 'viewer');
$$;

REVOKE EXECUTE ON FUNCTION public.byra_task_clients(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_task_clients(boolean) TO authenticated, service_role;

COMMENT ON FUNCTION public.byra_task_clients(boolean) IS
  'The (byrå team, client company) pairs whose recurring tasks the caller reaches: a member of the byrå team and of the client company (company_members). With p_for_write, a viewer membership is left out. The RLS rule of byra_task_rules and byra_task_completions.';

-- =============================================================================
-- 4. Guards
-- =============================================================================

-- SECURITY DEFINER: the client and owner checks read facts the caller may not
-- see (another member's company memberships), so they answer the same for
-- every caller. On insert the caller's own access is asked first, so a caller
-- outside the team learns nothing from the answer.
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
       AND ROW(NEW.team_id, NEW.company_id, NEW.title, NEW.note, NEW.cadence, NEW.weekday, NEW.month_day,
               NEW.starts_on, NEW.ended_on, NEW.created_at)
           IS NOT DISTINCT FROM
           ROW(OLD.team_id, OLD.company_id, OLD.title, OLD.note, OLD.cadence, OLD.weekday, OLD.month_day,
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

REVOKE EXECUTE ON FUNCTION public.byra_task_rules_guard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_task_rules_guard() TO authenticated, service_role;

CREATE TRIGGER byra_task_rules_guard
  BEFORE INSERT OR UPDATE ON public.byra_task_rules
  FOR EACH ROW EXECUTE FUNCTION public.byra_task_rules_guard();

-- Insert only: a tick is never edited from a session (no UPDATE grant), and an
-- account's hard delete (done_by to NULL) keeps when the tick was made.
CREATE OR REPLACE FUNCTION public.byra_task_completions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_team_id uuid;
  v_company_id uuid;
BEGIN
  SELECT r.team_id, r.company_id INTO v_team_id, v_company_id
  FROM public.byra_task_rules r
  WHERE r.id = NEW.rule_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'byra_task_completions: no such rule'
      USING ERRCODE = '23503';
  END IF;
  NEW.team_id := v_team_id;
  NEW.company_id := v_company_id;
  -- Who and when are the caller's and now: a tick is never written for someone else.
  NEW.done_by := COALESCE(auth.uid(), NEW.done_by);
  NEW.done_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER byra_task_completions_guard
  BEFORE INSERT ON public.byra_task_completions
  FOR EACH ROW EXECUTE FUNCTION public.byra_task_completions_guard();

-- =============================================================================
-- 5. Row level security and grants
-- =============================================================================

ALTER TABLE public.byra_task_rules ENABLE ROW LEVEL SECURITY;

CREATE POLICY byra_task_rules_select ON public.byra_task_rules
  FOR SELECT TO authenticated
  USING ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients() r));

CREATE POLICY byra_task_rules_insert ON public.byra_task_rules
  FOR INSERT TO authenticated
  WITH CHECK ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients(true) r));

CREATE POLICY byra_task_rules_update ON public.byra_task_rules
  FOR UPDATE TO authenticated
  USING ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients(true) r))
  WITH CHECK ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients(true) r));

GRANT SELECT, INSERT, UPDATE ON TABLE public.byra_task_rules TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_task_rules TO service_role;
-- no-grant: anon on public.byra_task_rules (byrå team members only)

ALTER TABLE public.byra_task_completions ENABLE ROW LEVEL SECURITY;

CREATE POLICY byra_task_completions_select ON public.byra_task_completions
  FOR SELECT TO authenticated
  USING ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients() r));

CREATE POLICY byra_task_completions_insert ON public.byra_task_completions
  FOR INSERT TO authenticated
  WITH CHECK ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients(true) r));

CREATE POLICY byra_task_completions_delete ON public.byra_task_completions
  FOR DELETE TO authenticated
  USING ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients(true) r));

GRANT SELECT, INSERT, DELETE ON TABLE public.byra_task_completions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_task_completions TO service_role;
-- no-grant: anon on public.byra_task_completions (byrå team members only)

-- =============================================================================
-- 6. reschedule_byra_task_rule()
-- =============================================================================

CREATE OR REPLACE FUNCTION public.reschedule_byra_task_rule(
  p_rule_id uuid,
  p_title text,
  p_note text,
  p_assignee_user_id uuid,
  p_cadence text,
  p_weekday smallint,
  p_month_day smallint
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

  -- Ends today (the guard sets the day); the successor starts today.
  UPDATE public.byra_task_rules
  SET ended_on = public.stockholm_today()
  WHERE id = v_old.id;

  INSERT INTO public.byra_task_rules
    (team_id, company_id, title, note, cadence, weekday, month_day, assignee_user_id)
  VALUES
    (v_old.team_id, v_old.company_id, p_title, p_note, p_cadence, p_weekday, p_month_day, p_assignee_user_id)
  RETURNING id INTO v_new_id;

  RETURN v_new_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.reschedule_byra_task_rule(uuid, text, text, uuid, text, smallint, smallint) IS
  'Gives a byrå recurring task a new schedule: ends the rule today and starts its successor today with the given title, note, owner and schedule, in one transaction. Runs as the caller, so RLS and the guards apply. Returns the new rule id.';

NOTIFY pgrst, 'reload schema';
