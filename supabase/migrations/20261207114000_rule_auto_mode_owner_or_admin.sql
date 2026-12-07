-- A counterpart rule books matching bank lines on its own once it is on the
-- rules ladder's 'auto' step (src/lib/rules/autopilot.ts). Who may put it
-- there: the owner or an admin of the company, the same people who accept a
-- grant. The app's route checks it (PATCH /api/rules/[id]), but a signed-in
-- member can also write categorization_templates through the Data API, where
-- the row's update policy lets any writer of the company through. So the
-- database holds the rule as well.
--
-- categorization_templates_auto_mode_guard: an INSERT or UPDATE that puts a
-- rule on 'auto' (from any other mode, or born there) is refused for a
-- signed-in caller who is not the owner or an admin
-- (public.user_is_company_admin, the predicate of the admin-only policies).
-- The service role (auth.uid() NULL: jobs, imports, the API-key and MCP
-- doors) is not a signed-in member and passes; its doors cannot ask for
-- 'auto' (the counterparty-templates.update operation takes propose and
-- paused only). A rule already on 'auto' keeps every other write, and moving
-- off 'auto' is never refused: both only take autonomy away or leave it.
--
-- Catalogue-only: a function and a trigger, no table rewrite, no backfill
-- (no rule is on 'auto' today).

CREATE OR REPLACE FUNCTION public.categorization_templates_auto_mode_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR public.user_is_company_admin(NEW.company_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'RULE_AUTO_MODE_ADMIN_ONLY: only the owner or an admin lets a rule book on its own'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

REVOKE ALL ON FUNCTION public.categorization_templates_auto_mode_guard() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.categorization_templates_auto_mode_guard() IS
  'Only the owner, an admin or the service role puts a counterpart rule on the ladder''s auto step, where it books matching bank lines on its own (src/lib/rules/autopilot.ts).';

DROP TRIGGER IF EXISTS categorization_templates_auto_mode_guard_insert ON public.categorization_templates;
CREATE TRIGGER categorization_templates_auto_mode_guard_insert
  BEFORE INSERT ON public.categorization_templates
  FOR EACH ROW
  WHEN (NEW.mode = 'auto')
  EXECUTE FUNCTION public.categorization_templates_auto_mode_guard();

DROP TRIGGER IF EXISTS categorization_templates_auto_mode_guard_update ON public.categorization_templates;
CREATE TRIGGER categorization_templates_auto_mode_guard_update
  BEFORE UPDATE ON public.categorization_templates
  FOR EACH ROW
  WHEN (NEW.mode = 'auto' AND OLD.mode IS DISTINCT FROM 'auto')
  EXECUTE FUNCTION public.categorization_templates_auto_mode_guard();
