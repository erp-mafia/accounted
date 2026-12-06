-- Byrå kundkännedom: a byrå's dated customer due diligence record per client
-- company, under Klienter.
-- pg-test: tests/pg/byra-client-kyc.pg.test.ts
--
-- WHY
-- ---
-- An accounting firm (1 kap. 2 § 19 Lag (2017:630) om åtgärder mot penningtvätt
-- och finansiering av terrorism) must know its customer before and during the
-- business relationship (3 kap. 1, 4 §§) and keep the record of what it did
-- for five years (5 kap. 3 §). A byrå that moved its clients to Accounted kept
-- that record in another system.
--
-- WHAT
-- ----
-- 1. byra_client_kyc: one row per assessment a byrå team made of one of its
--    client companies, append-only. What the act asks the firm to document:
--    - risk_level and risk_reason: the customer's risk profile, low, normal or
--      high, and what it rests on (2 kap. 3 §; 3 kap. 15-16 §§);
--    - pep and pep_note: whether the customer or its beneficial owner is a
--      politically exposed person, a family member or a known associate
--      (3 kap. 10 §), and when so, the measures taken (3 kap. 19 §: where the
--      assets come from, who approved the relationship);
--    - purpose: the purpose and nature of the business relationship (3 kap. 12 §);
--    - identity_methods and identity_note: how the customer's identity was
--      checked (3 kap. 7 §);
--    - beneficial_owner_assessment_id: the company's own LRVH 2:1 assessment
--      of its beneficial owners in force when the record was made (3 kap. 8 §),
--      linked, never copied: the names stay in that record. The guard sets it
--      to the company's latest assessment, whatever the writer sends;
--    - created_by and created_at: who made it and when, set by the guard.
--    No personnummer and no copy of the owners' details: only what the act asks.
--    A new record supersedes the one before; the earlier ones stay, never
--    edited and never deleted from a session.
-- 2. The access rule is byra_task_clients(for_write) (20261129161947), the one
--    home of which (byrå team, client company) pairs a person reaches: a member
--    of the byrå team and of the client company, and to write, not as a
--    viewer. A member limited to chosen clients reaches only those. The
--    client's own users outside the byrå team read nothing: the record may
--    carry the firm's view of a risk, which it must not tell the customer
--    (4 kap. 9 §, 5 kap. 7 §). For the same reason the table has no
--    write_audit_log trigger (every member of the company reads audit_log) and
--    stays out of the company's archive export.
-- 3. Guards: an insert from a session is the caller's (created_by), now
--    (created_at), for a pair the caller reaches for writing, and for a live
--    client company of the byrå team; any other update or delete is refused,
--    but a foreign key that nulls the link or the author, and a delete that
--    cascades from the company or the team.
--
-- ROLLING DEPLOY
-- --------------
-- A new table only. Code running before this migration never reads it; code
-- running after it before the migration lands reads a missing table (42P01 /
-- PGRST205) as no records and answers a write with a retryable 503.

-- The foreign keys take a short lock on companies, teams and the assessments:
-- fail the job and retry rather than queue requests behind a long transaction.
SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. public.byra_client_kyc
-- =============================================================================

CREATE TABLE public.byra_client_kyc (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id                         uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id                      uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  risk_level                      text NOT NULL,
  risk_reason                     text NOT NULL,
  pep                             boolean NOT NULL,
  pep_note                        text,
  purpose                         text NOT NULL,
  identity_methods                text[] NOT NULL,
  identity_note                   text,
  beneficial_owner_assessment_id  uuid REFERENCES public.beneficial_owner_assessments(id) ON DELETE SET NULL,
  created_by                      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at                      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_client_kyc_risk_level
    CHECK (risk_level IN ('low', 'normal', 'high')),
  CONSTRAINT byra_client_kyc_risk_reason
    CHECK (risk_reason = btrim(risk_reason) AND char_length(risk_reason) BETWEEN 1 AND 2000),
  CONSTRAINT byra_client_kyc_pep_note
    CHECK (
      (pep AND pep_note IS NOT NULL AND pep_note = btrim(pep_note) AND char_length(pep_note) BETWEEN 1 AND 2000)
      OR (NOT pep AND pep_note IS NULL)
    ),
  CONSTRAINT byra_client_kyc_purpose
    CHECK (purpose = btrim(purpose) AND char_length(purpose) BETWEEN 1 AND 2000),
  CONSTRAINT byra_client_kyc_identity_methods
    CHECK (
      cardinality(identity_methods) BETWEEN 1 AND 4
      AND identity_methods <@ ARRAY['registry_extract', 'bankid', 'id_document', 'other']::text[]
    ),
  CONSTRAINT byra_client_kyc_identity_note
    CHECK (identity_note IS NULL OR (identity_note = btrim(identity_note) AND char_length(identity_note) BETWEEN 1 AND 2000)),
  CONSTRAINT byra_client_kyc_other_identity_named
    CHECK (NOT ('other' = ANY (identity_methods)) OR identity_note IS NOT NULL)
);

COMMENT ON TABLE public.byra_client_kyc IS
  'A byrå team''s customer due diligence (kundkännedom, Lag 2017:630 3 kap.) of one of its client companies: risk profile and its reason, the PEP answer, the purpose of the relationship, how identity was checked, the company''s beneficial owner assessment then in force, who and when. Append-only: a new record supersedes, the earlier stay. Read by the byrå team members who reach the client, never by the client''s own users.';
COMMENT ON COLUMN public.byra_client_kyc.risk_level IS
  'The customer''s risk profile (2 kap. 3 §): low, normal or high.';
COMMENT ON COLUMN public.byra_client_kyc.pep IS
  'Whether the customer or its beneficial owner is a politically exposed person, a family member or a known associate (3 kap. 10 §). When true, pep_note says what was done (3 kap. 19 §).';
COMMENT ON COLUMN public.byra_client_kyc.identity_methods IS
  'How the identity was checked (3 kap. 7 §): registry_extract (registreringsbevis or Bolagsverket), bankid, id_document, other (identity_note says what).';
COMMENT ON COLUMN public.byra_client_kyc.beneficial_owner_assessment_id IS
  'The company''s latest beneficial_owner_assessments row when the record was made (LRVH 2:1), set by the guard. NULL when the company had none.';

CREATE INDEX idx_byra_client_kyc_team_company
  ON public.byra_client_kyc (team_id, company_id, created_at DESC);
CREATE INDEX idx_byra_client_kyc_company ON public.byra_client_kyc (company_id);
CREATE INDEX idx_byra_client_kyc_created_by
  ON public.byra_client_kyc (created_by)
  WHERE created_by IS NOT NULL;
CREATE INDEX idx_byra_client_kyc_assessment
  ON public.byra_client_kyc (beneficial_owner_assessment_id)
  WHERE beneficial_owner_assessment_id IS NOT NULL;

-- =============================================================================
-- 2. Guards
-- =============================================================================

-- SECURITY DEFINER: the client check reads the company's team, and the link
-- reads the company's assessments, the same for every caller. The caller's own
-- reach is asked first, so a caller outside the team learns nothing from the
-- answer.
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
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.byra_client_kyc_guard() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER byra_client_kyc_guard
  BEFORE INSERT ON public.byra_client_kyc
  FOR EACH ROW EXECUTE FUNCTION public.byra_client_kyc_guard();

-- Kept as made. Let through: a delete that cascades from the company or the
-- team (or an operator's delete under gnubok.allow_delete, past the act's
-- longest retention of ten years, 5 kap. 4 §), and an update that only nulls
-- the author or the assessment link (their foreign keys' ON DELETE SET NULL).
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
         OR NEW.beneficial_owner_assessment_id IS NOT DISTINCT FROM OLD.beneficial_owner_assessment_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'BYRA_CLIENT_KYC_APPEND_ONLY: a kundkännedom record is kept as made; a new one supersedes it (% refused)', TG_OP
    USING ERRCODE = 'check_violation';
END;
$$;

REVOKE ALL ON FUNCTION public.byra_client_kyc_append_only() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER byra_client_kyc_append_only
  BEFORE UPDATE OR DELETE ON public.byra_client_kyc
  FOR EACH ROW EXECUTE FUNCTION public.byra_client_kyc_append_only();

-- =============================================================================
-- 3. Row level security and grants
-- =============================================================================

ALTER TABLE public.byra_client_kyc ENABLE ROW LEVEL SECURITY;

CREATE POLICY byra_client_kyc_select ON public.byra_client_kyc
  FOR SELECT TO authenticated
  USING ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients() r));

CREATE POLICY byra_client_kyc_insert ON public.byra_client_kyc
  FOR INSERT TO authenticated
  WITH CHECK ((team_id, company_id) IN (SELECT r.team_id, r.company_id FROM public.byra_task_clients(true) r));

-- No UPDATE or DELETE for a session: a record is superseded, never edited.
GRANT SELECT, INSERT ON TABLE public.byra_client_kyc TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_client_kyc TO service_role;
-- no-grant: anon on public.byra_client_kyc (byrå team members only)

-- =============================================================================
-- 4. The access rule names its new table
-- =============================================================================

COMMENT ON FUNCTION public.byra_task_clients(boolean) IS
  'The (byrå team, client company) pairs whose recurring tasks and kundkännedom the caller reaches: a member of the byrå team and of the client company (company_members). With p_for_write, a viewer membership is left out. The RLS rule of byra_task_rules, byra_task_completions and byra_client_kyc.';

NOTIFY pgrst, 'reload schema';
