-- How far a bank line's amount may lie from a rule's earlier ones before the
-- rule, on the ladder's 'auto' step, waits for a person instead of booking
-- the line on its own (src/lib/rules/autopilot-gate.ts lineFitsRule).
--
-- categorization_templates.auto_amount_limit: 25 or 10 percent outside the
-- amounts the rule was last booked on, or 0, the same amount as the last
-- time. 25 is the limit every rule had as a constant in the code, so every
-- existing rule books as it did. Chosen by whoever lets the rule book on its
-- own, and on the rule's page (PATCH /api/rules/[id]).
--
-- A wider limit on a rule already on 'auto' lets it book more, so it takes
-- the owner or an admin, as putting the rule there does: the same function,
-- categorization_templates_auto_mode_guard() (20261226182800), on one more
-- trigger. A narrower limit only takes autonomy away and is never refused.
--
-- categorization_templates_bump_version() lists the columns whose change is
-- not a new version of the rule; auto_amount_limit joins them, since it says
-- when the rule books and never what. Without it, choosing a limit would end
-- 'auto' (categorization_templates_auto_ends_on_change) and void the
-- decisions the rule has earned it on. Re-created here with the list plus
-- that one column.
--
-- The audit trigger (audit_categorization_templates_update) logs the column
-- with the rest of the row: it strips only the learning columns.
--
-- Locks and deploy order:
--   * ADD COLUMN with a constant default is a catalogue change. The CHECK is
--     validated at once: categorization_templates is small.
--   * lock_timeout fails the job fast instead of queueing the learning writes
--     behind a long transaction; re-running the job retries.
--   * The code may go live first: until this runs, every rule reads the
--     default (42703), and choosing a limit fails with nothing changed.
--
-- pg-test: tests/pg/rule-amount-limit.pg.test.ts

SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.categorization_templates
  ADD COLUMN IF NOT EXISTS auto_amount_limit smallint NOT NULL DEFAULT 25;

DO $$
BEGIN
  ALTER TABLE public.categorization_templates
    ADD CONSTRAINT categorization_templates_auto_amount_limit_check
      CHECK (auto_amount_limit IN (0, 10, 25));
EXCEPTION WHEN duplicate_object THEN
  NULL;
END;
$$;

COMMENT ON COLUMN public.categorization_templates.auto_amount_limit IS
  'How far outside its earlier amounts, in percent, a rule on the ladder''s auto step books a bank line on its own: 25, 10, or 0 for the same amount as the last time. Read by src/lib/rules/autopilot-gate.ts; set through PATCH /api/rules/[id].';

DROP TRIGGER IF EXISTS categorization_templates_auto_limit_guard_update ON public.categorization_templates;
CREATE TRIGGER categorization_templates_auto_limit_guard_update
  BEFORE UPDATE ON public.categorization_templates
  FOR EACH ROW
  WHEN (NEW.mode = 'auto' AND OLD.mode = 'auto' AND NEW.auto_amount_limit > OLD.auto_amount_limit)
  EXECUTE FUNCTION public.categorization_templates_auto_mode_guard();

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
    'always_review',
    'auto_amount_limit'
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
