-- Byrå kundkännedom: what Bolagsverket's registers said about a client, read
-- when the byrå assesses it and kept with the assessment.
-- pg-test: tests/pg/byra-client-register-checks.pg.test.ts
--
-- WHY
-- ---
-- An investigation of a customer's beneficial owner must at least be a search
-- in the register of beneficial owners (Lag (2017:630) 3 kap. 8 §), the
-- customer's identity may be checked against a register extract (3 kap. 7 §),
-- and what was done is kept for five years after the relationship ends (5 kap.
-- 3 §). byra_client_kyc linked only the company's own assessment of its
-- beneficial owners, so the firm's own search had nowhere to be kept.
--
-- WHAT
-- ----
-- 1. byra_client_register_checks: one row per read of the registers a byrå
--    team made about one of its client companies: the facts as the registers
--    gave them (name, status, board and management, who signs, beneficial
--    owners), the number asked for, who and when. Names only, never a
--    personnummer: the writer drops them, and a CHECK refuses the keys the
--    provider sends them under. Append-only.
-- 2. Written by the service role only: the server reads the register and
--    writes what it answered, so a session cannot say what the register said.
-- 3. Read by whom byra_client_kyc is read by: the team members who reach the
--    client, and the team's owners and admins also after the relationship
--    ended. Never by the client's own users (4 kap. 9 §), so no audit_log
--    trigger and no archive export, as for byra_client_kyc.
-- 4. byra_client_kyc.register_check_id: the team's latest check of the client
--    when the record is made, at most 30 days old, set by the guard whatever
--    the writer sends, as beneficial_owner_assessment_id is.
--
-- ROLLING DEPLOY
-- --------------
-- A new table and a new nullable column. Code running before this migration
-- never reads them; code running after it before the migration lands reads a
-- missing table or column as no check.

SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. public.byra_client_register_checks
-- =============================================================================

CREATE TABLE public.byra_client_register_checks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id     uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id  uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  org_number  text NOT NULL,
  facts       jsonb NOT NULL,
  checked_by  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  checked_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_client_register_checks_org_number
    CHECK (org_number ~ '^[0-9]{10}$'),
  CONSTRAINT byra_client_register_checks_facts
    CHECK (jsonb_typeof(facts) = 'object' AND facts::text !~* '"[a-z_]*personal_?identity_?number"')
);

COMMENT ON TABLE public.byra_client_register_checks IS
  'What Bolagsverket''s registers said about a byrå team''s client company when the team read them for its kundkännedom (Lag 2017:630 3 kap. 7-8 §§): name, status, board and management, signatories and beneficial owners by name, the number asked for, who and when. Append-only, written by the service role only. Read by the byrå team members who reach the client, and by the team''s owners and admins also after the relationship ended (5 kap. 3 §); never by the client''s own users.';
COMMENT ON COLUMN public.byra_client_register_checks.facts IS
  'The answer as lib/clients/register-facts.ts RegisterFacts holds it. Names only, never a personnummer.';

CREATE INDEX idx_byra_client_register_checks_team_company
  ON public.byra_client_register_checks (team_id, company_id, checked_at DESC);
CREATE INDEX idx_byra_client_register_checks_company
  ON public.byra_client_register_checks (company_id);
CREATE INDEX idx_byra_client_register_checks_checked_by
  ON public.byra_client_register_checks (checked_by)
  WHERE checked_by IS NOT NULL;

-- Kept as made. Let through, as byra_client_kyc_append_only does: a delete
-- that cascades from the company or the team (or an operator's, under
-- gnubok.allow_delete), and an update that only nulls who made it.
CREATE OR REPLACE FUNCTION public.byra_client_register_checks_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 OR current_setting('gnubok.allow_delete', true) = 'true' THEN
      RETURN OLD;
    END IF;
  ELSIF ROW(NEW.id, NEW.team_id, NEW.company_id, NEW.org_number, NEW.facts, NEW.checked_at)
        IS NOT DISTINCT FROM
        ROW(OLD.id, OLD.team_id, OLD.company_id, OLD.org_number, OLD.facts, OLD.checked_at)
    AND (NEW.checked_by IS NULL OR NEW.checked_by IS NOT DISTINCT FROM OLD.checked_by) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'BYRA_CLIENT_REGISTER_CHECKS_APPEND_ONLY: a register check is kept as made (% refused)', TG_OP
    USING ERRCODE = 'check_violation';
END;
$$;

REVOKE ALL ON FUNCTION public.byra_client_register_checks_append_only() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER byra_client_register_checks_append_only
  BEFORE UPDATE OR DELETE ON public.byra_client_register_checks
  FOR EACH ROW EXECUTE FUNCTION public.byra_client_register_checks_append_only();

ALTER TABLE public.byra_client_register_checks ENABLE ROW LEVEL SECURITY;

CREATE POLICY byra_client_register_checks_select ON public.byra_client_register_checks
  FOR SELECT TO authenticated
  USING ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients() r));

CREATE POLICY byra_client_register_checks_select_team_admin ON public.byra_client_register_checks
  FOR SELECT TO authenticated
  USING (
    team_id IN (
      SELECT tm.team_id
      FROM public.team_members tm
      WHERE tm.user_id = (SELECT auth.uid())
        AND tm.role IN ('owner', 'admin')
    )
  );

GRANT SELECT ON TABLE public.byra_client_register_checks TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_client_register_checks TO service_role;
-- no-grant: anon on public.byra_client_register_checks (byrå team members only)

-- =============================================================================
-- 2. byra_client_kyc.register_check_id
-- =============================================================================

ALTER TABLE public.byra_client_kyc
  ADD COLUMN register_check_id uuid REFERENCES public.byra_client_register_checks(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.byra_client_kyc.register_check_id IS
  'The byrå team''s latest byra_client_register_checks row of the client when the record was made, at most 30 days old, set by the guard. NULL when the registers had not been read.';

CREATE INDEX idx_byra_client_kyc_register_check
  ON public.byra_client_kyc (register_check_id)
  WHERE register_check_id IS NOT NULL;

-- As in 20261207001500, with the register check linked beside the assessment.
CREATE OR REPLACE FUNCTION public.byra_client_kyc_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.byra_task_clients(true) r
      WHERE r.team_id = NEW.team_id AND r.company_id = NEW.company_id
    ) THEN
      RAISE EXCEPTION 'new row violates row-level security policy for table "byra_client_kyc"'
        USING ERRCODE = '42501';
    END IF;
    -- Written from a session: the record is the caller's, whatever is sent.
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
    RAISE EXCEPTION 'byra_client_kyc: the company is not a client of this byrå team'
      USING ERRCODE = '22023';
  END IF;

  NEW.created_at := now();
  -- The company's beneficial owners as it last assessed them: linked, never copied.
  NEW.beneficial_owner_assessment_id := (
    SELECT a.id
    FROM public.beneficial_owner_assessments a
    WHERE a.company_id = NEW.company_id
    ORDER BY a.assessed_on DESC, a.created_at DESC, a.id DESC
    LIMIT 1
  );
  -- The team's own latest read of the registers, while it is recent enough to rest an assessment on.
  NEW.register_check_id := (
    SELECT r.id
    FROM public.byra_client_register_checks r
    WHERE r.team_id = NEW.team_id
      AND r.company_id = NEW.company_id
      AND r.checked_at > now() - interval '30 days'
    ORDER BY r.checked_at DESC, r.id DESC
    LIMIT 1
  );
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.byra_client_kyc_guard() FROM PUBLIC, anon, authenticated;

-- As in 20261207001500: the register check link may be nulled by its foreign key, never changed.
CREATE OR REPLACE FUNCTION public.byra_client_kyc_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 OR current_setting('gnubok.allow_delete', true) = 'true' THEN
      RETURN OLD;
    END IF;
  ELSIF ROW(NEW.id, NEW.team_id, NEW.company_id, NEW.risk_level, NEW.risk_reason, NEW.pep, NEW.pep_note,
            NEW.purpose, NEW.identity_methods, NEW.identity_note, NEW.created_at)
        IS NOT DISTINCT FROM
        ROW(OLD.id, OLD.team_id, OLD.company_id, OLD.risk_level, OLD.risk_reason, OLD.pep, OLD.pep_note,
            OLD.purpose, OLD.identity_methods, OLD.identity_note, OLD.created_at)
    AND (NEW.created_by IS NULL OR NEW.created_by IS NOT DISTINCT FROM OLD.created_by)
    AND (NEW.beneficial_owner_assessment_id IS NULL
         OR NEW.beneficial_owner_assessment_id IS NOT DISTINCT FROM OLD.beneficial_owner_assessment_id)
    AND (NEW.register_check_id IS NULL
         OR NEW.register_check_id IS NOT DISTINCT FROM OLD.register_check_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'BYRA_CLIENT_KYC_APPEND_ONLY: a kundkännedom record is kept as made; a new one supersedes it (% refused)', TG_OP
    USING ERRCODE = 'check_violation';
END;
$$;

REVOKE ALL ON FUNCTION public.byra_client_kyc_append_only() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.byra_task_clients(boolean) IS
  'The (byrå team, client company) pairs whose recurring tasks and kundkännedom the caller reaches: a member of the byrå team and of the client company (company_members). With p_for_write, a viewer membership is left out. The RLS rule of byra_task_rules, byra_task_completions, byra_client_kyc and byra_client_register_checks.';

NOTIFY pgrst, 'reload schema';
