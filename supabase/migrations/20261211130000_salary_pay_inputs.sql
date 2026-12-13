-- The pay-input register (löneunderlag från andra system).
-- pg-test: tests/pg/salary-pay-inputs.pg.test.ts
--
-- A time, staffing or HR system sends what an employee is owed as rows of
-- (employee, pay type, date, quantity or amount): OB hours, overtime, mertid,
-- a bonus, traktamente. They wait here, beside the worked-days and absence
-- registers, until the salary run whose avvikelseperiod holds their date reads
-- them. The run makes one payslip line per row through the company's pay type
-- (salary_pay_types): the pay type decides the line type, and with it tax,
-- avgifter, the AGI field and the vacation basis. lib/salary/pay-inputs.ts
-- holds the commands; the calculation (lib/salary/run-calculation.ts) derives
-- the lines and marks each with salary_line_items.source_pay_input_id.
--
-- The register locks of the other two registers apply (lib/salary/
-- register-locks.ts): a row a run in review, approved, paid or booked has
-- read is not rewritten, and a row dated inside a paid or declared run's
-- window is a late row, carried to the next draft run (carried_to_run_id).
--
-- One row per (employee, date, pay type, source, external_ref): resending the
-- same file or request converges on the same rows. external_ref is '' unless
-- the sender tells two rows of the same day and pay type apart.

CREATE TABLE public.salary_pay_inputs (
  id                uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  company_id        uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id       uuid NOT NULL,
  pay_type_id       uuid NOT NULL,
  input_date        date NOT NULL,
  -- Hours, days or pieces; negative for a correction the sender makes. With
  -- no amount the run prices it: quantity x unit_price, else x the pay
  -- type's default price.
  quantity          numeric(10, 2),
  unit_price        numeric(14, 2),
  -- A fixed amount, used as sent (the sign follows the line type).
  amount            numeric(14, 2),
  description       text,
  -- {sie_dim_no: code}, merged over the employee's default dimensions on the
  -- line (salary_line_items.dimensions).
  dimensions        jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Who sent it: 'api' unless the sender names itself (a tool, a file kind).
  source            text NOT NULL DEFAULT 'api',
  external_ref      text NOT NULL DEFAULT '',
  -- The later run that pays this row because the run whose window holds its
  -- date was already paid or declared. NULL: the run whose window holds it.
  carried_to_run_id uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT salary_pay_inputs_id_company_id_key UNIQUE (id, company_id),
  -- Same-company integrity by construction: an input never names another
  -- company's employee, pay type or run.
  CONSTRAINT salary_pay_inputs_employee_fkey
    FOREIGN KEY (employee_id, company_id) REFERENCES public.employees (id, company_id) ON DELETE CASCADE,
  CONSTRAINT salary_pay_inputs_pay_type_fkey
    FOREIGN KEY (pay_type_id, company_id) REFERENCES public.salary_pay_types (id, company_id),
  CONSTRAINT salary_pay_inputs_carried_to_run_fkey
    FOREIGN KEY (carried_to_run_id, company_id) REFERENCES public.salary_runs (id, company_id),
  CONSTRAINT salary_pay_inputs_quantity_or_amount CHECK (quantity IS NOT NULL OR amount IS NOT NULL),
  CONSTRAINT salary_pay_inputs_quantity_nonzero CHECK (quantity IS NULL OR quantity <> 0),
  CONSTRAINT salary_pay_inputs_unit_price_nonnegative CHECK (unit_price IS NULL OR unit_price >= 0),
  CONSTRAINT salary_pay_inputs_description_length CHECK (
    description IS NULL OR char_length(btrim(description)) BETWEEN 1 AND 200
  ),
  CONSTRAINT salary_pay_inputs_dimensions_object CHECK (jsonb_typeof(dimensions) = 'object'),
  CONSTRAINT salary_pay_inputs_source_format CHECK (source ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
  CONSTRAINT salary_pay_inputs_external_ref_length CHECK (char_length(external_ref) <= 100)
);

COMMENT ON TABLE public.salary_pay_inputs IS
  'Pay inputs from other systems (OB, overtime, bonus, traktamente) as rows of employee, pay type, date and quantity or amount. The salary run whose avvikelseperiod holds the date makes a payslip line of each through its pay type (lib/salary/pay-inputs.ts).';

-- The natural key: a resend converges on the same rows.
CREATE UNIQUE INDEX salary_pay_inputs_natural_key
  ON public.salary_pay_inputs (employee_id, input_date, pay_type_id, source, external_ref);

-- The calculation and the company list read by date.
CREATE INDEX idx_salary_pay_inputs_company_date
  ON public.salary_pay_inputs (company_id, input_date);

CREATE INDEX idx_salary_pay_inputs_carried_to_run
  ON public.salary_pay_inputs (carried_to_run_id)
  WHERE carried_to_run_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.salary_pay_inputs TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.salary_pay_inputs TO authenticated;
-- no-grant: anon on public.salary_pay_inputs (employee pay data, never public)

ALTER TABLE public.salary_pay_inputs ENABLE ROW LEVEL SECURITY;

CREATE POLICY salary_pay_inputs_select ON public.salary_pay_inputs
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY salary_pay_inputs_insert ON public.salary_pay_inputs
  FOR INSERT WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

CREATE POLICY salary_pay_inputs_update ON public.salary_pay_inputs
  FOR UPDATE USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  )
  WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

CREATE POLICY salary_pay_inputs_delete ON public.salary_pay_inputs
  FOR DELETE USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

-- The table-level writer guard every company-scoped table carries
-- (20260902093000): it also fires inside SECURITY DEFINER bodies.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.salary_pay_inputs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_salary_pay_inputs
  BEFORE UPDATE ON public.salary_pay_inputs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_salary_pay_inputs
  AFTER INSERT OR UPDATE OR DELETE ON public.salary_pay_inputs
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- The input a derived payslip line was made from. Every calculation deletes
-- the lines that carry it and derives them again (the source_recurring_line_id
-- lifecycle). NO ACTION: an input a line still names is not removed, so a
-- line on a paid run keeps its input; a company deletion that cascades to
-- both sides is checked at statement end, after both are gone. Added NOT
-- VALID, so this migration scans nothing (every existing row has a null
-- source_pay_input_id); 20261211130100 validates it in its own transaction.
-- salary_line_items is written by every calculation: fail the migration job
-- instead of queueing writes behind a long lock.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_line_items
    ADD COLUMN source_pay_input_id uuid;
  ALTER TABLE public.salary_line_items
    ADD CONSTRAINT salary_line_items_source_pay_input_fkey
    FOREIGN KEY (source_pay_input_id, company_id)
    REFERENCES public.salary_pay_inputs (id, company_id)
    NOT VALID;
END;
$$;

CREATE INDEX idx_salary_line_items_source_pay_input
  ON public.salary_line_items (source_pay_input_id)
  WHERE source_pay_input_id IS NOT NULL;

COMMENT ON COLUMN public.salary_line_items.source_pay_input_id IS
  'The pay input (salary_pay_inputs) the calculation derived this line from; null for every other line. Deleted and derived again on every calculation.';

NOTIFY pgrst, 'reload schema';
