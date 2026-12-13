-- A person's mark that they checked one payslip of a salary run (payroll
-- plan, phase 1, the Kontroll step).
-- pg-test: tests/pg/salary-payslip-checks.pg.test.ts
--
-- Optional and never blocking: "N av M kontrollerade" helps a person go
-- through a run before approving it (lib/salary/run-review.ts). A check is
-- for the payslip as it was: checked_net is the net pay when it was marked,
-- and a payslip whose net has moved since (a recalculation) reads as not
-- checked again. One row per run and employee; unchecking deletes it.

CREATE TABLE public.salary_payslip_checks (
  -- Its own id: the audit trigger records NEW.id, and the full archive pages by it.
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  salary_run_id uuid NOT NULL,
  employee_id   uuid NOT NULL,
  company_id    uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- Who checked it; the company keeps the record with the run.
  checked_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  checked_at    timestamptz NOT NULL DEFAULT now(),
  -- The payslip's net pay when it was checked.
  checked_net   numeric(14, 2) NOT NULL,

  -- One check per payslip: the upsert's conflict target.
  CONSTRAINT salary_payslip_checks_run_employee_key UNIQUE (salary_run_id, employee_id),
  -- A check never names another company's run or employee; it goes with them.
  CONSTRAINT salary_payslip_checks_run_fkey
    FOREIGN KEY (salary_run_id, company_id) REFERENCES public.salary_runs (id, company_id) ON DELETE CASCADE,
  CONSTRAINT salary_payslip_checks_employee_fkey
    FOREIGN KEY (employee_id, company_id) REFERENCES public.employees (id, company_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.salary_payslip_checks IS
  'A person''s optional mark that they checked one payslip of a salary run before approval, with the net pay it was checked at (lib/salary/run-review.ts). Never blocks anything.';

CREATE INDEX salary_payslip_checks_company_idx ON public.salary_payslip_checks (company_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.salary_payslip_checks TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.salary_payslip_checks TO authenticated;
-- no-grant: anon on public.salary_payslip_checks (payroll review marks, never public)

ALTER TABLE public.salary_payslip_checks ENABLE ROW LEVEL SECURITY;

CREATE POLICY salary_payslip_checks_select ON public.salary_payslip_checks
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY salary_payslip_checks_insert ON public.salary_payslip_checks
  FOR INSERT WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

CREATE POLICY salary_payslip_checks_update ON public.salary_payslip_checks
  FOR UPDATE USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  )
  WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

CREATE POLICY salary_payslip_checks_delete ON public.salary_payslip_checks
  FOR DELETE USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

-- The table-level writer guard every company-scoped table carries
-- (20260902093000): it also fires inside SECURITY DEFINER bodies.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.salary_payslip_checks
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER audit_salary_payslip_checks
  AFTER INSERT OR UPDATE OR DELETE ON public.salary_payslip_checks
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

NOTIFY pgrst, 'reload schema';
