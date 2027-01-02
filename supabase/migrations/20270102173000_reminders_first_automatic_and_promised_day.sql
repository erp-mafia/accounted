-- Two things about payment reminders:
--
--   company_settings.reminders_automatic_max_level
--     How far automatic sending goes while reminders_automatic_at is set:
--     1 sends the first reminder by itself and leaves the second and the
--     final one for a person, 3 sends all of them. NULL beside a set
--     reminders_automatic_at reads as 3, what the mode meant before this
--     column. Set by Accounted only, like the two columns beside it: the
--     guard trigger keeps a member's own write off it and clears it when
--     reminders are turned off.
--
--   invoice_reminders.promised_on, and the answer 'will_pay'
--     The day the customer said they pay by, on the answer page of a
--     reminder (/invoice-action/[token]). The next reminder waits for that
--     day (src/lib/reminders/policy.ts). It is the customer's word only: the
--     invoice's due date does not move.
--
-- list_reminder_batch_companies() also returns the level, so the daily run
-- reads it with the rest of the switch. Its return type changes, so it is
-- dropped and created again with the same grants.
--
-- Schema only, no data UPDATE.
--
-- pg-test: tests/pg/reminders-automatic-mode.pg.test.ts
-- pg-test: tests/pg/invoice-reminders-engine.pg.test.ts

-- ── How far automatic sending goes ───────────────────────────────────

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS reminders_automatic_max_level smallint;

ALTER TABLE public.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_reminders_automatic_max_level_check;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_reminders_automatic_max_level_check
  CHECK (reminders_automatic_max_level IS NULL OR reminders_automatic_max_level IN (1, 3));

COMMENT ON COLUMN public.company_settings.reminders_automatic_max_level IS
  'The highest reminder level sent without approval while reminders_automatic_at is set: 1 the first reminder only, 3 (or NULL) all. Set by Accounted only; cleared when reminders are turned off.';

CREATE OR REPLACE FUNCTION public.guard_reminders_automatic()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.send_invoice_reminders IS NOT TRUE THEN
    NEW.reminders_automatic_at := NULL;
    NEW.reminders_automatic_by := NULL;
    NEW.reminders_automatic_max_level := NULL;
  ELSIF current_user IN ('authenticated', 'anon') OR COALESCE(auth.role(), '') IN ('authenticated', 'anon') THEN
    -- A member's write never moves it: only Accounted does.
    IF TG_OP = 'UPDATE' THEN
      NEW.reminders_automatic_at := OLD.reminders_automatic_at;
      NEW.reminders_automatic_by := OLD.reminders_automatic_by;
      NEW.reminders_automatic_max_level := OLD.reminders_automatic_max_level;
    ELSE
      NEW.reminders_automatic_at := NULL;
      NEW.reminders_automatic_by := NULL;
      NEW.reminders_automatic_max_level := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_reminders_automatic() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS company_settings_guard_reminders_automatic ON public.company_settings;
CREATE TRIGGER company_settings_guard_reminders_automatic
  BEFORE INSERT OR UPDATE OF send_invoice_reminders, reminders_automatic_at, reminders_automatic_by, reminders_automatic_max_level
  ON public.company_settings
  FOR EACH ROW EXECUTE FUNCTION public.guard_reminders_automatic();

DROP FUNCTION IF EXISTS public.list_reminder_batch_companies();
CREATE FUNCTION public.list_reminder_batch_companies()
RETURNS TABLE (
  company_id uuid,
  reminders_automatic_at timestamptz,
  reminders_automatic_by uuid,
  reminders_automatic_max_level smallint,
  automatic_by_admin boolean
)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT
    cs.company_id,
    cs.reminders_automatic_at,
    cs.reminders_automatic_by,
    cs.reminders_automatic_max_level,
    EXISTS (
      SELECT 1
      FROM public.company_members AS member
      WHERE member.company_id = cs.company_id
        AND member.user_id = cs.reminders_automatic_by
        AND member.role IN ('owner', 'admin')
    )
  FROM public.company_settings AS cs
  JOIN public.companies AS c ON c.id = cs.company_id
  WHERE cs.send_invoice_reminders IS TRUE
    AND cs.reminders_enabled_at IS NOT NULL
    AND c.archived_at IS NULL
    AND cs.is_sandbox IS NOT TRUE
    AND NOT EXISTS (
      SELECT 1 FROM public.company_migration_resets AS m WHERE m.source_company_id = cs.company_id
    );
$$;

REVOKE ALL ON FUNCTION public.list_reminder_batch_companies() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_reminder_batch_companies() TO service_role;

COMMENT ON FUNCTION public.list_reminder_batch_companies() IS
  'The companies the daily reminder run visits: reminders on and stamped, not archived, not a migration-reset source, not a sandbox. Service role only.';

-- ── The day the customer said they pay by ────────────────────────────

ALTER TABLE public.invoice_reminders
  ADD COLUMN IF NOT EXISTS promised_on date;

ALTER TABLE public.invoice_reminders
  DROP CONSTRAINT IF EXISTS invoice_reminders_response_type_check;
ALTER TABLE public.invoice_reminders
  ADD CONSTRAINT invoice_reminders_response_type_check
  CHECK (response_type IN ('marked_paid', 'disputed', 'will_pay'));

ALTER TABLE public.invoice_reminders
  DROP CONSTRAINT IF EXISTS invoice_reminders_promised_on_shape;
ALTER TABLE public.invoice_reminders
  ADD CONSTRAINT invoice_reminders_promised_on_shape
  CHECK ((response_type IS NOT DISTINCT FROM 'will_pay') = (promised_on IS NOT NULL));

COMMENT ON COLUMN public.invoice_reminders.promised_on IS
  'The day the customer said they pay by (response_type will_pay, answer page). The next reminder waits for it; the invoice''s due date does not move.';

-- authenticated reads every column but action_token (tests/pg/credential-columns.pg.test.ts).
GRANT SELECT (promised_on) ON public.invoice_reminders TO authenticated;

NOTIFY pgrst, 'reload schema';
