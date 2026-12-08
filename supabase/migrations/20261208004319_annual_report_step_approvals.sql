-- The steps of the nine-step årsredovisning that a person has read and
-- approved ("Godkänn och fortsätt"), one row per company, räkenskapsår and
-- step.
--
-- An approval is a working note for the people preparing the document, not a
-- legal act and not a gate: the server decides nothing from it. It records
-- what the step showed when it was approved (fingerprint, computed by the
-- page from the step's figures, answers and texts), so the step reads as not
-- approved again once its content changes. Steps 8 and 9 (signatures and
-- filing) are never approved here; their state comes from the signatures,
-- the AGM fields and the Bolagsverket submission.

CREATE TABLE public.annual_report_step_approvals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  fiscal_period_id uuid NOT NULL REFERENCES public.fiscal_periods(id) ON DELETE CASCADE,
  step_key         text NOT NULL,
  fingerprint      text NOT NULL,
  approved_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_at      timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT annual_report_step_approvals_step_key_check CHECK (step_key IN (
    'company',
    'income_statement',
    'balance_sheet',
    'tax',
    'disposition',
    'notes',
    'directors_report'
  )),
  CONSTRAINT annual_report_step_approvals_fingerprint_check CHECK (char_length(fingerprint) BETWEEN 1 AND 128),
  CONSTRAINT annual_report_step_approvals_unique UNIQUE (company_id, fiscal_period_id, step_key)
);

COMMENT ON TABLE public.annual_report_step_approvals IS
  'Which steps of the nine-step årsredovisning a person approved, and the fingerprint of what the step showed then. A working note, never a gate.';

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.annual_report_step_approvals TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.annual_report_step_approvals TO authenticated;

ALTER TABLE public.annual_report_step_approvals ENABLE ROW LEVEL SECURITY;

CREATE POLICY annual_report_step_approvals_select ON public.annual_report_step_approvals
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

-- An approval names a year of its own company: the route checks it too,
-- the policy holds it for a direct insert or update.
CREATE POLICY annual_report_step_approvals_insert ON public.annual_report_step_approvals
  FOR INSERT WITH CHECK (
    public.caller_can_write_company(company_id)
    AND approved_by = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.fiscal_periods fp
      WHERE fp.id = annual_report_step_approvals.fiscal_period_id
        AND fp.company_id = annual_report_step_approvals.company_id
    )
  );

CREATE POLICY annual_report_step_approvals_update ON public.annual_report_step_approvals
  FOR UPDATE USING (public.caller_can_write_company(company_id))
  WITH CHECK (
    public.caller_can_write_company(company_id)
    AND approved_by = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.fiscal_periods fp
      WHERE fp.id = annual_report_step_approvals.fiscal_period_id
        AND fp.company_id = annual_report_step_approvals.company_id
    )
  );

CREATE POLICY annual_report_step_approvals_delete ON public.annual_report_step_approvals
  FOR DELETE USING (public.caller_can_write_company(company_id));

CREATE TRIGGER annual_report_step_approvals_updated_at
  BEFORE UPDATE ON public.annual_report_step_approvals
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_annual_report_step_approvals
  AFTER INSERT OR UPDATE OR DELETE ON public.annual_report_step_approvals
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();
