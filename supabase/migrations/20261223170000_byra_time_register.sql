-- The byrå's time register: the hours a firm's team works, per person and
-- day, on a client, on the firm itself or away.
-- pg-test: tests/pg/byra-time-register.pg.test.ts
--
-- WHY
-- ---
-- An accounting firm that runs its clients in Accounted had nowhere to keep
-- the hours behind that work: it kept a time system beside the cockpit, with
-- its own list of the same clients.
--
-- WHAT
-- ----
-- 1. byra_time_entries: one stretch of work of one person on one day, owned
--    by the byrå team: hours worked, hours to bill, what kind of work it was
--    (activity) and a note. kind says where the hours went: client (a client
--    company, or a customer outside Accounted named in client_name),
--    internal (the firm's own work) or absence (hours away; no reason is
--    kept). client_name is written by the guard for a client company, so the
--    row still says who it was for when the client has left the firm.
--    external_reference is the caller's own id of the row, unique in the
--    team: sending it again updates the row instead of adding one.
-- 2. byra_time_weeks: a locked week of one person. The row is the lock;
--    unlocking deletes it. While it is there the person's hours of that week
--    take no change.
-- 3. byra_time_teams(): the byrå teams the caller is in, and whether they run
--    them (owner, admin). The access rule of both tables:
--    - a person reads and writes their own hours;
--    - an owner or admin also reads and corrects the client rows of everyone
--      in the team (what a client's work is made of), and may add hours for
--      them (an import), but never reads another person's internal hours or
--      absence;
--    - the clients' own users read nothing: a client company's members reach
--      neither table, whatever their role.
-- 4. byra_time_week_totals(from, to) and byra_time_week_totals_for(user, ..):
--    hours per person and week: worked, billable, internal, absence, and the
--    lock. An owner or admin gets the whole team, others themselves. This is
--    the only way an owner sees another person's internal hours and absence:
--    as a week's sum.
-- 5. Guards (BEFORE triggers):
--    - the client is a live client company of the team, and in a session one
--      the caller reaches (byra_task_clients: reading the client is enough,
--      as the hours are the firm's record and never the client's);
--    - the person is a member of the team, and neither the person, the team,
--      who wrote the row nor its source ever changes;
--    - a locked week refuses (55000). An unchanged row passes, so an import
--      sent again after the lock is still answered;
--    - in a session created_by and locked_by are the signed-in person.
--    A hard-deleted account or company sets its column to NULL, also in a
--    locked week, and a deleted team takes its rows with it.
--
-- ROLLING DEPLOY
-- --------------
-- New tables and functions only. Code running before this migration reads a
-- missing table or function as not there yet and answers a retryable 503.

-- The foreign keys take a short lock on companies and teams: fail the job and
-- retry rather than queue requests behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. public.byra_time_entries
-- =============================================================================

CREATE TABLE public.byra_time_entries (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id             uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  user_id             uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  kind                text NOT NULL,
  company_id          uuid REFERENCES public.companies(id) ON DELETE SET NULL,
  client_name         text,
  activity            text,
  worked_on           date NOT NULL,
  hours               numeric(5,2) NOT NULL,
  billable_hours      numeric(5,2) NOT NULL DEFAULT 0,
  note                text,
  source              text NOT NULL DEFAULT 'app',
  external_reference  text,
  created_by          uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_time_entries_kind CHECK (kind IN ('client', 'internal', 'absence')),
  CONSTRAINT byra_time_entries_client CHECK (
    (kind = 'client' AND client_name IS NOT NULL)
    OR (kind <> 'client' AND client_name IS NULL AND company_id IS NULL AND billable_hours = 0)
  ),
  CONSTRAINT byra_time_entries_client_name
    CHECK (client_name IS NULL OR char_length(client_name) BETWEEN 1 AND 300),
  -- Hours away say nothing about what the person did, or why they were away.
  CONSTRAINT byra_time_entries_activity
    CHECK (activity IS NULL OR (kind <> 'absence' AND activity = btrim(activity) AND char_length(activity) BETWEEN 1 AND 120)),
  CONSTRAINT byra_time_entries_hours CHECK (hours > 0 AND hours <= 24),
  CONSTRAINT byra_time_entries_billable CHECK (billable_hours >= 0 AND billable_hours <= 24),
  CONSTRAINT byra_time_entries_note CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 1000),
  CONSTRAINT byra_time_entries_source CHECK (source IN ('app', 'api', 'agent')),
  CONSTRAINT byra_time_entries_external_reference_shape
    CHECK (external_reference IS NULL OR char_length(external_reference) BETWEEN 1 AND 200),
  -- A full constraint, not a partial index: an import upserts on it. NULLs never collide.
  CONSTRAINT byra_time_entries_external_reference UNIQUE (team_id, external_reference)
);

COMMENT ON TABLE public.byra_time_entries IS
  'The hours of a byrå team, per person and day: on a client, internal or absence. The firm''s own record: a client company''s members never read it. Written through src/lib/byra/time/write.ts.';
COMMENT ON COLUMN public.byra_time_entries.user_id IS
  'Whose hours they are. Never changes; NULL once the account is hard-deleted.';
COMMENT ON COLUMN public.byra_time_entries.company_id IS
  'The client company. NULL on client hours for a customer outside Accounted (client_name says who), and once the company is hard-deleted.';
COMMENT ON COLUMN public.byra_time_entries.client_name IS
  'Who the client hours were for: written by the guard from the client company when it is set or changed, else as the caller named the customer.';
COMMENT ON COLUMN public.byra_time_entries.billable_hours IS
  'The hours to bill for the work: the worked hours unless set apart, 0 when the work is not billed. Always 0 for internal hours and absence.';
COMMENT ON COLUMN public.byra_time_entries.external_reference IS
  'The id of the row in the system that sent it, unique in the team: sent again it updates the row.';

CREATE INDEX idx_byra_time_entries_person ON public.byra_time_entries (team_id, user_id, worked_on);
CREATE INDEX idx_byra_time_entries_day ON public.byra_time_entries (team_id, worked_on);
CREATE INDEX idx_byra_time_entries_client
  ON public.byra_time_entries (company_id, worked_on)
  WHERE company_id IS NOT NULL;
CREATE INDEX idx_byra_time_entries_user
  ON public.byra_time_entries (user_id)
  WHERE user_id IS NOT NULL;
CREATE INDEX idx_byra_time_entries_created_by
  ON public.byra_time_entries (created_by)
  WHERE created_by IS NOT NULL;

-- =============================================================================
-- 2. public.byra_time_weeks
-- =============================================================================

CREATE TABLE public.byra_time_weeks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id     uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  week_start  date NOT NULL,
  locked_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  locked_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_time_weeks_monday CHECK (EXTRACT(isodow FROM week_start) = 1),
  CONSTRAINT byra_time_weeks_once UNIQUE (team_id, user_id, week_start)
);

COMMENT ON TABLE public.byra_time_weeks IS
  'A locked week of one person in a byrå team''s time register (week_start = its Monday). The row is the lock: while it is there the person''s byra_time_entries of the week take no change, and unlocking deletes it.';

CREATE INDEX idx_byra_time_weeks_user ON public.byra_time_weeks (user_id);
CREATE INDEX idx_byra_time_weeks_locked_by
  ON public.byra_time_weeks (locked_by)
  WHERE locked_by IS NOT NULL;

-- =============================================================================
-- 3. The access rule
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_time_teams()
RETURNS TABLE (team_id uuid, manages boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT tm.team_id, tm.role IN ('owner', 'admin')
  FROM public.team_members tm
  JOIN public.teams t
    ON t.id = tm.team_id AND t.kind = 'byra'
  WHERE tm.user_id = (SELECT auth.uid());
$$;

REVOKE EXECUTE ON FUNCTION public.byra_time_teams() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_time_teams() TO authenticated, service_role;

COMMENT ON FUNCTION public.byra_time_teams() IS
  'The byrå teams the caller is in, and whether they run them (owner or admin): the RLS rule of byra_time_entries and byra_time_weeks.';

-- =============================================================================
-- 4. Guards
-- =============================================================================

-- SECURITY DEFINER: the client, member and lock checks read facts the caller
-- may not see (the lock of a person an owner's key writes for), so they answer
-- the same for every caller.
CREATE OR REPLACE FUNCTION public.byra_time_entries_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- The team itself is being deleted, and its rows with it.
    IF NOT EXISTS (SELECT 1 FROM public.teams t WHERE t.id = OLD.team_id) THEN
      RETURN OLD;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    -- Who first wrote the row, from where and when, stays (an import sends them again); a hard-deleted
    -- account or company sets its column to NULL.
    NEW.source := OLD.source;
    NEW.created_at := OLD.created_at;
    IF NEW.created_by IS NOT NULL OR EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.created_by) THEN
      NEW.created_by := OLD.created_by;
    END IF;
    IF NEW.team_id IS DISTINCT FROM OLD.team_id
       OR (NEW.user_id IS DISTINCT FROM OLD.user_id
           AND (NEW.user_id IS NOT NULL OR EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id))) THEN
      RAISE EXCEPTION 'byra_time_entries: the team and the person of a time entry never change'
        USING ERRCODE = '22023';
    END IF;
    IF NEW.company_id IS NOT DISTINCT FROM OLD.company_id AND NEW.company_id IS NOT NULL THEN
      NEW.client_name := OLD.client_name;
    END IF;
    -- Nothing said about the work changed: let through, locked week or not.
    IF ROW(NEW.kind, NEW.client_name, NEW.activity, NEW.worked_on, NEW.hours, NEW.billable_hours, NEW.note, NEW.external_reference)
         IS NOT DISTINCT FROM
         ROW(OLD.kind, OLD.client_name, OLD.activity, OLD.worked_on, OLD.hours, OLD.billable_hours, OLD.note, OLD.external_reference)
       AND (NEW.company_id IS NOT DISTINCT FROM OLD.company_id
            OR (NEW.company_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id))) THEN
      RETURN NEW;
    END IF;
    NEW.updated_at := now();
  ELSE
    IF v_caller IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.byra_time_teams() t WHERE t.team_id = NEW.team_id) THEN
        RAISE EXCEPTION 'new row violates row-level security policy for table "byra_time_entries"'
          USING ERRCODE = '42501';
      END IF;
      NEW.source := 'app';
      NEW.created_by := v_caller;
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.team_members tm
      JOIN public.teams t ON t.id = tm.team_id AND t.kind = 'byra'
      WHERE tm.team_id = NEW.team_id AND tm.user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'byra_time_entries: the person is not a member of this byrå team'
        USING ERRCODE = '22023';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
  END IF;

  -- The client, when it is set or changed: its name follows it.
  IF (TG_OP = 'INSERT' AND NEW.company_id IS NOT NULL)
     OR (TG_OP = 'UPDATE' AND NEW.company_id IS NOT NULL AND NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
    IF v_caller IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.byra_task_clients(false) r
      WHERE r.team_id = NEW.team_id AND r.company_id = NEW.company_id
    ) THEN
      RAISE EXCEPTION 'byra_time_entries: the caller does not reach this client'
        USING ERRCODE = '42501';
    END IF;
    SELECT left(COALESCE(NULLIF(btrim(cs.company_name), ''), c.name), 300)
    INTO NEW.client_name
    FROM public.companies c
    LEFT JOIN public.company_settings cs ON cs.company_id = c.id
    WHERE c.id = NEW.company_id
      AND c.team_id = NEW.team_id
      AND c.archived_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'byra_time_entries: the company is not a client of this byrå team'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- The lock. An insert that meets its own external_reference becomes an update, which answers for itself.
  IF TG_OP = 'INSERT' AND NEW.external_reference IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.byra_time_entries e
    WHERE e.team_id = NEW.team_id AND e.external_reference = NEW.external_reference
  ) THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.byra_time_weeks w
    WHERE (TG_OP <> 'INSERT' AND w.team_id = OLD.team_id AND w.user_id = OLD.user_id
           AND w.week_start = date_trunc('week', OLD.worked_on)::date)
       OR (TG_OP <> 'DELETE' AND w.team_id = NEW.team_id AND w.user_id = NEW.user_id
           AND w.week_start = date_trunc('week', NEW.worked_on)::date)
  ) THEN
    RAISE EXCEPTION 'byra_time_entries: the week is locked'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.byra_time_entries_guard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_time_entries_guard() TO authenticated, service_role;

CREATE TRIGGER byra_time_entries_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.byra_time_entries
  FOR EACH ROW EXECUTE FUNCTION public.byra_time_entries_guard();

CREATE OR REPLACE FUNCTION public.byra_time_weeks_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.team_members tm
    JOIN public.teams t ON t.id = tm.team_id AND t.kind = 'byra'
    WHERE tm.team_id = NEW.team_id AND tm.user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'byra_time_weeks: the person is not a member of this byrå team'
      USING ERRCODE = '22023';
  END IF;
  NEW.locked_by := COALESCE(auth.uid(), NEW.locked_by);
  NEW.locked_at := now();
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.byra_time_weeks_guard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_time_weeks_guard() TO authenticated, service_role;

-- Insert only: a lock is never edited (no UPDATE grant to a session), and an
-- account's hard delete (locked_by to NULL) keeps when it was made.
CREATE TRIGGER byra_time_weeks_guard
  BEFORE INSERT ON public.byra_time_weeks
  FOR EACH ROW EXECUTE FUNCTION public.byra_time_weeks_guard();

-- =============================================================================
-- 5. Row level security and grants
-- =============================================================================

ALTER TABLE public.byra_time_entries ENABLE ROW LEVEL SECURITY;

CREATE POLICY byra_time_entries_select ON public.byra_time_entries
  FOR SELECT TO authenticated
  USING (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR (kind = 'client' AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages))
  );

CREATE POLICY byra_time_entries_insert ON public.byra_time_entries
  FOR INSERT TO authenticated
  WITH CHECK (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages)
  );

CREATE POLICY byra_time_entries_update ON public.byra_time_entries
  FOR UPDATE TO authenticated
  USING (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR (kind = 'client' AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages))
  )
  WITH CHECK (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR (kind = 'client' AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages))
  );

CREATE POLICY byra_time_entries_delete ON public.byra_time_entries
  FOR DELETE TO authenticated
  USING (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR (kind = 'client' AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages))
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_time_entries TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_time_entries TO service_role;
-- no-grant: anon on public.byra_time_entries (byrå team members only)

ALTER TABLE public.byra_time_weeks ENABLE ROW LEVEL SECURITY;

CREATE POLICY byra_time_weeks_select ON public.byra_time_weeks
  FOR SELECT TO authenticated
  USING (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages)
  );

CREATE POLICY byra_time_weeks_insert ON public.byra_time_weeks
  FOR INSERT TO authenticated
  WITH CHECK (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages)
  );

CREATE POLICY byra_time_weeks_delete ON public.byra_time_weeks
  FOR DELETE TO authenticated
  USING (
    (user_id = (SELECT auth.uid()) AND team_id IN (SELECT t.team_id FROM public.byra_time_teams() t))
    OR team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages)
  );

GRANT SELECT, INSERT, DELETE ON TABLE public.byra_time_weeks TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_time_weeks TO service_role;
-- no-grant: anon on public.byra_time_weeks (byrå team members only)

-- =============================================================================
-- 6. Hours per person and week
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_time_week_totals_for(p_user_id uuid, p_from date, p_to date)
RETURNS TABLE (
  team_id         uuid,
  user_id         uuid,
  week_start      date,
  worked_hours    numeric,
  billable_hours  numeric,
  internal_hours  numeric,
  absence_hours   numeric,
  locked_at       timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH reach AS (
    SELECT tm.team_id, tm.role IN ('owner', 'admin') AS manages
    FROM public.team_members tm
    JOIN public.teams t ON t.id = tm.team_id AND t.kind = 'byra'
    WHERE tm.user_id = p_user_id
  ),
  sums AS (
    SELECT e.team_id, e.user_id, date_trunc('week', e.worked_on)::date AS week_start,
           COALESCE(sum(e.hours) FILTER (WHERE e.kind <> 'absence'), 0) AS worked_hours,
           sum(e.billable_hours) AS billable_hours,
           COALESCE(sum(e.hours) FILTER (WHERE e.kind = 'internal'), 0) AS internal_hours,
           COALESCE(sum(e.hours) FILTER (WHERE e.kind = 'absence'), 0) AS absence_hours
    FROM public.byra_time_entries e
    JOIN reach r ON r.team_id = e.team_id
    WHERE e.user_id IS NOT NULL
      AND (r.manages OR e.user_id = p_user_id)
      AND e.worked_on >= date_trunc('week', p_from)::date
      AND e.worked_on < date_trunc('week', p_to)::date + 7
    GROUP BY 1, 2, 3
  ),
  locks AS (
    SELECT w.team_id, w.user_id, w.week_start, w.locked_at
    FROM public.byra_time_weeks w
    JOIN reach r ON r.team_id = w.team_id
    WHERE (r.manages OR w.user_id = p_user_id)
      AND w.week_start >= date_trunc('week', p_from)::date
      AND w.week_start <= p_to
  )
  SELECT team_id, user_id, week_start,
         COALESCE(s.worked_hours, 0), COALESCE(s.billable_hours, 0),
         COALESCE(s.internal_hours, 0), COALESCE(s.absence_hours, 0), l.locked_at
  FROM sums s
  FULL JOIN locks l USING (team_id, user_id, week_start);
$$;

REVOKE EXECUTE ON FUNCTION public.byra_time_week_totals_for(uuid, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.byra_time_week_totals_for(uuid, date, date) TO service_role;

COMMENT ON FUNCTION public.byra_time_week_totals_for(uuid, date, date) IS
  'Hours per person and week of the byrå teams a user is in, for the weeks from..to touches: the whole team for an owner or admin, the user alone otherwise. A week''s sums only: which client, day or activity is never in the answer. The one home of the rule: byra_time_week_totals() reads it for the caller, the service-role doors (MCP, v1) for the key''s user. Service role only.';

CREATE OR REPLACE FUNCTION public.byra_time_week_totals(p_from date, p_to date)
RETURNS TABLE (
  team_id         uuid,
  user_id         uuid,
  week_start      date,
  worked_hours    numeric,
  billable_hours  numeric,
  internal_hours  numeric,
  absence_hours   numeric,
  locked_at       timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT * FROM public.byra_time_week_totals_for((SELECT auth.uid()), p_from, p_to);
$$;

REVOKE EXECUTE ON FUNCTION public.byra_time_week_totals(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_time_week_totals(date, date) TO authenticated, service_role;

COMMENT ON FUNCTION public.byra_time_week_totals(date, date) IS
  'byra_time_week_totals_for() for the signed-in caller.';

NOTIFY pgrst, 'reload schema';
