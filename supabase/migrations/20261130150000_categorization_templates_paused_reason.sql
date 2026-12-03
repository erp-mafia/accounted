-- Why a rule was paused.
--
-- categorization_templates.paused_reason: the reason a person gave when
-- pausing the rule on the Regler page (PATCH /api/rules/[id] requires one,
-- 1 to 200 characters). NULL on a rule paused without one (the soft delete
-- through is_active, an agent's pause, every pause before this column) and
-- on every rule that is not paused.
--
-- Cleared whenever the mode leaves paused, the way paused_at is cleared: by
-- categorization_templates_sync_mode(), re-created here with one line before
-- each RETURN, so a reason never outlives its pause and a rule paused again
-- later carries only the new reason. A reason written on a rule that is not
-- paused is dropped the same way.
--
-- categorization_templates_bump_version() lists the state columns whose
-- change is not a new version of the rule; paused_reason joins them beside
-- mode and paused_at, since pausing never changes what the rule books.
-- Re-created here with the list plus that one column.
--
-- The audit trigger (audit_categorization_templates_update) logs the column
-- with the rest of the row: it strips only the learning columns.
--
-- Locks and deploy order:
--   * ADD COLUMN without a default is a catalogue change. The CHECK is
--     validated at once: categorization_templates is small and every existing
--     row is NULL.
--   * lock_timeout fails the job fast instead of queueing the learning writes
--     behind a long transaction; re-running the job retries.
--   * The code may go live first: until this runs, the rule page reads no
--     reason (42703) and a pause is written without one (PGRST204).
--
-- pg-test: tests/pg/categorization-templates-paused-reason.pg.test.ts

SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.categorization_templates
  ADD COLUMN IF NOT EXISTS paused_reason text;

DO $$
BEGIN
  ALTER TABLE public.categorization_templates
    ADD CONSTRAINT categorization_templates_paused_reason_check
      CHECK (paused_reason IS NULL OR (btrim(paused_reason) <> '' AND char_length(paused_reason) <= 200));
EXCEPTION WHEN duplicate_object THEN
  NULL;
END;
$$;

COMMENT ON COLUMN public.categorization_templates.paused_reason IS
  'Why a person paused the rule, 1 to 200 characters (PATCH /api/rules/[id]). NULL when the rule is not paused or was paused without one; cleared by categorization_templates_sync_mode() when the mode leaves paused.';

-- Re-created with the search_path 20261130122726 pinned on it: CREATE OR
-- REPLACE drops a function's SET clauses, so leaving it out would undo that pin.
CREATE OR REPLACE FUNCTION public.categorization_templates_sync_mode()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT NEW.is_active THEN
      NEW.mode := 'paused';
    END IF;
    IF NEW.mode = 'paused' THEN
      NEW.is_active := false;
      NEW.paused_at := COALESCE(NEW.paused_at, now());
    END IF;
    -- A reason belongs to a pause.
    IF NEW.mode <> 'paused' THEN
      NEW.paused_reason := NULL;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: the side that changed wins. is_active is what the engine reads.
  IF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    IF NEW.is_active THEN
      IF NEW.mode = 'paused' THEN
        NEW.mode := 'propose';
      END IF;
      NEW.paused_at := NULL;
    ELSE
      NEW.mode := 'paused';
      NEW.paused_at := COALESCE(NEW.paused_at, now());
    END IF;
  ELSIF NEW.mode IS DISTINCT FROM OLD.mode THEN
    NEW.is_active := (NEW.mode <> 'paused');
    NEW.paused_at := CASE WHEN NEW.mode = 'paused' THEN COALESCE(NEW.paused_at, now()) ELSE NULL END;
  END IF;
  -- A reason belongs to a pause: cleared whenever the mode leaves paused.
  IF NEW.mode <> 'paused' THEN
    NEW.paused_reason := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.categorization_templates_bump_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
  -- The rule's state and learning counters: changing them is not a new
  -- version. Everything else is what the rule books.
  v_state constant text[] := ARRAY[
    'version',
    'updated_at',
    'created_at',
    'user_id',
    'counterparty_aliases',
    'occurrence_count',
    'confidence',
    'last_seen_date',
    'corrections',
    'source',
    'is_active',
    'mode',
    'paused_at',
    'paused_reason',
    'always_review'
  ];
BEGIN
  IF (to_jsonb(NEW) - v_state) IS DISTINCT FROM (to_jsonb(OLD) - v_state) THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  RETURN NEW;
END;
$function$;

NOTIFY pgrst, 'reload schema';
