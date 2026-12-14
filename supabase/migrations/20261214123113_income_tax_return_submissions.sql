-- income_tax_return_submissions: each INK2 or INK3 that Accounted put in the
-- company's eget utrymme at Skatteverket through the Inkomstdeklaration 2-4
-- API, and what Skatteverket answered.
-- pg-test: tests/pg/income-tax-return-submissions.pg.test.ts
--
-- An upload files nothing. "Underlaget anses aldrig inkommet till
-- Skatteverket så länge det ligger i det egna utrymmet": the return is filed
-- when a behörig företrädare signs it on Mina sidor (Tjänstebeskrivning
-- Inkomstdeklaration 2-4 v1.04 avsnitt 1.3 and 2.3). A later upload for the
-- same year replaces the underlag there ("det alltid är det senaste
-- deklarationsunderlaget som visas"), so each attempt is a row of its own,
-- and the newest saved one is the one waiting for a signature. The status
-- check reads the years with a saved underlag that Skatteverket does not yet
-- list as filed.
--
-- Append-only for every session: members read their company's attempts, a
-- writer records one for the active company, and nobody changes or removes
-- one (no UPDATE or DELETE grant or policy), as with what is sent to an
-- authority elsewhere. The rows go with their company or räkenskapsår.

CREATE TABLE public.income_tax_return_submissions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        uuid NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  -- The year belongs to the same company (the fiscal_periods (id, company_id) key).
  fiscal_period_id  uuid NOT NULL,
  form              text NOT NULL CHECK (form IN ('INK2', 'INK3')),
  -- The räkenskapsår's last day, as the API names the year (raTom).
  ra_tom            date NOT NULL,
  -- The taxonomy version the XBRL followed (taxonomyFor, from Skatteverket's
  -- "Användningsperioder för olika taxonomiversioner").
  taxonomy_version  text NOT NULL,
  environment       text NOT NULL CHECK (environment IN ('test', 'production')),
  -- What Skatteverket answered (lib/income-tax-client.ts IncomeTaxUploadOutcome),
  -- 'unknown' when no answer came back.
  outcome           text NOT NULL
                    CHECK (outcome IN ('saved', 'refused', 'not_found', 'not_open', 'request_refused', 'skv_failing', 'unknown')),
  -- Skatteverket's id for the received underlag.
  mottaget          text,
  -- The deep link to Granska och skicka in on Mina sidor.
  signing_url       text CHECK (signing_url IS NULL OR signing_url LIKE 'https://%'),
  -- Skatteverket's own findings on a refusal, one sentence each.
  skv_errors        jsonb,
  -- The day Skatteverket opens the period, when it answered that it has not.
  opens_on          date,
  -- sha256 of the XBRL instance sent, to tell when the books have moved on.
  xbrl_sha256       text NOT NULL CHECK (xbrl_sha256 ~ '^[0-9a-f]{64}$'),
  -- Who sent it (write_audit_log reads user_id). No reference to
  -- auth.users: the attempt is the company's history and outlives the
  -- account, as skatteverket_api_audit_log.user_id.
  user_id           uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT income_tax_return_submissions_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.income_tax_return_submissions IS
  'Each INK2 or INK3 put in the company''s eget utrymme at Skatteverket through the Inkomstdeklaration 2-4 API, and the answer. Append-only. An upload files nothing: the return is filed when it is signed on Mina sidor.';

CREATE INDEX idx_income_tax_return_submissions_year
  ON public.income_tax_return_submissions (company_id, fiscal_period_id, created_at DESC);

-- The status check's read: saved underlag, newest first.
CREATE INDEX idx_income_tax_return_submissions_saved
  ON public.income_tax_return_submissions (created_at DESC)
  WHERE outcome = 'saved';

ALTER TABLE public.income_tax_return_submissions ENABLE ROW LEVEL SECURITY;

CREATE POLICY income_tax_return_submissions_select ON public.income_tax_return_submissions
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY income_tax_return_submissions_insert ON public.income_tax_return_submissions
  FOR INSERT TO authenticated
  WITH CHECK (
    company_id = public.current_active_company_id()
    AND public.current_user_can_write()
    AND user_id = auth.uid()
  );

CREATE TRIGGER audit_income_tax_return_submissions
  AFTER INSERT ON public.income_tax_return_submissions
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

GRANT SELECT, INSERT ON TABLE public.income_tax_return_submissions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.income_tax_return_submissions TO service_role;
-- no-grant: anon on public.income_tax_return_submissions (company data: signed-in members and the service role only)

NOTIFY pgrst, 'reload schema';
