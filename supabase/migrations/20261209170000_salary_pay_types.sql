-- The company's own pay types (löneartsregister).
-- pg-test: tests/pg/salary-pay-types.pg.test.ts
--
-- A pay type is a company-named preset over ONE existing payslip line type:
-- its own code (what a time or HR system sends), a name for the payslip, and
-- optionally an account and a default unit price. What the line does to the
-- pay (tax, arbetsgivaravgifter, the AGI field, the vacation basis) follows
-- the line type it is built on (lib/salary/line-item-roles.ts), so a new
-- pay type changes no rule. lib/salary/pay-types.ts holds the commands.
--
-- A payslip line made from a pay type names it in salary_line_items.pay_type_id
-- and keeps its own copy of the type, description, account and price: changing
-- a pay type later never changes an existing line or a posted verifikat.
--
-- A pay type is never deleted, only switched off (is_active false): lines and
-- correction runs point at it.

-- Same-company integrity by construction (the dimensions pattern): the
-- composite key lets salary_line_items bind pay_type_id to its own company_id.
CREATE TABLE public.salary_pay_types (
  id                 uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  company_id         uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  code               text NOT NULL,
  name               text NOT NULL,
  -- The payslip line type the pay type is built on: every line type a person
  -- or another system can send, never the derived öresavrundning or a text row.
  item_type          text NOT NULL,
  account_number     text,
  default_unit_price numeric(14, 2),
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT salary_pay_types_id_company_id_key UNIQUE (id, company_id),
  CONSTRAINT salary_pay_types_code_format CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$'),
  CONSTRAINT salary_pay_types_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT salary_pay_types_item_type_check CHECK (item_type IN (
    'monthly_salary', 'hourly_salary',
    'overtime', 'overtime_50', 'overtime_100',
    'ob_weekday_evening', 'ob_weekend', 'ob_night', 'ob_holiday',
    'bonus', 'commission',
    'gross_deduction_pension', 'gross_deduction_other',
    'benefit_car', 'benefit_housing', 'benefit_meals',
    'benefit_wellness', 'benefit_bike', 'benefit_other',
    'sick_karens', 'sick_day2_14', 'sick_day15_plus',
    'vab', 'parental_leave',
    'vacation', 'semesterersattning',
    'traktamente_taxfree', 'traktamente_taxable',
    'mileage_taxfree', 'mileage_taxable',
    'expense_reimbursement',
    'net_deduction_advance', 'net_deduction_union',
    'net_deduction_benefit_payment', 'net_deduction_other',
    'correction', 'other'
  )),
  CONSTRAINT salary_pay_types_account_format CHECK (
    account_number IS NULL OR account_number ~ '^[0-9]{4}$'
  )
);

COMMENT ON TABLE public.salary_pay_types IS
  'The company''s own pay types (löneartsregister): a code and a name over one payslip line type, with an optional account and default price. Tax, avgifter, AGI and vacation basis follow the line type. Switched off, never deleted (lib/salary/pay-types.ts).';

-- One code per company, whatever its case: a time system that sends "ob1"
-- and one that sends "OB1" mean the same pay type.
CREATE UNIQUE INDEX salary_pay_types_company_code_key
  ON public.salary_pay_types (company_id, lower(code));

GRANT SELECT, INSERT, UPDATE ON TABLE public.salary_pay_types TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.salary_pay_types TO authenticated;
-- no-grant: anon on public.salary_pay_types (company payroll configuration, never public)

ALTER TABLE public.salary_pay_types ENABLE ROW LEVEL SECURITY;

CREATE POLICY salary_pay_types_select ON public.salary_pay_types
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY salary_pay_types_insert ON public.salary_pay_types
  FOR INSERT WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

CREATE POLICY salary_pay_types_update ON public.salary_pay_types
  FOR UPDATE USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  )
  WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

-- No DELETE policy and no DELETE grant: a pay type is switched off, never removed.

-- The table-level writer guard every company-scoped table carries
-- (20260902093000): it also fires inside SECURITY DEFINER bodies.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.salary_pay_types
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_salary_pay_types
  BEFORE UPDATE ON public.salary_pay_types
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_salary_pay_types
  AFTER INSERT OR UPDATE OR DELETE ON public.salary_pay_types
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- The pay type a payslip line was made from. NO ACTION rather than RESTRICT:
-- a used pay type cannot be removed, while a company deletion that cascades
-- to both sides is checked at statement end, after both are gone (the
-- source_recurring_line_id convention). The key is added NOT VALID, so this
-- migration scans nothing: every existing row has a null pay_type_id, new
-- rows are checked at once, and 20261209170200 validates it in its own
-- transaction. salary_line_items is written by every calculation: fail the
-- migration job instead of queueing writes behind a long lock.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.salary_line_items
    ADD COLUMN pay_type_id uuid;
  ALTER TABLE public.salary_line_items
    ADD CONSTRAINT salary_line_items_pay_type_fkey
    FOREIGN KEY (pay_type_id, company_id)
    REFERENCES public.salary_pay_types (id, company_id)
    NOT VALID;
END;
$$;

CREATE INDEX idx_salary_line_items_pay_type
  ON public.salary_line_items (pay_type_id)
  WHERE pay_type_id IS NOT NULL;

COMMENT ON COLUMN public.salary_line_items.pay_type_id IS
  'The company pay type (salary_pay_types) the line was made from; null for a line made from a line type alone. The line keeps its own type, description, account and price.';

NOTIFY pgrst, 'reload schema';
