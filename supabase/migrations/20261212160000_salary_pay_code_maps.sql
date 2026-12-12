-- The pay codes a sender's files carry, mapped to the company's pay types.
-- pg-test: tests/pg/salary-pay-code-maps.pg.test.ts
--
-- A time or HR system writes its own codes in a pay file (PAXml lonart, a
-- CSV column): "310" for OB kväll in Planday, "ÖT1" for overtime. The first
-- time a code arrives, the person importing the file picks the company pay
-- type it means, or leaves its rows out; the choice is kept here so the next
-- file from the same sender goes through without asking
-- (lib/salary/pay-import). A code that equals a pay type's own code needs no
-- row: it matches by itself.
--
-- One row per (company, source, code), the code compared without regard to
-- case. pay_type_id NULL means "leave this code's rows out".

CREATE TABLE public.salary_pay_code_maps (
  id            uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  company_id    uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- The sender, as salary_pay_inputs.source names it ('planday', 'paxml', 'csv').
  source        text NOT NULL,
  -- The code as the file writes it.
  external_code text NOT NULL,
  pay_type_id   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  -- A mapping never names another company's pay type. A pay type is never
  -- deleted (it is switched off), so the cascade only follows a company's own
  -- deletion.
  CONSTRAINT salary_pay_code_maps_pay_type_fkey
    FOREIGN KEY (pay_type_id, company_id) REFERENCES public.salary_pay_types (id, company_id) ON DELETE CASCADE,
  CONSTRAINT salary_pay_code_maps_source_format CHECK (source ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
  CONSTRAINT salary_pay_code_maps_code_length CHECK (
    external_code = btrim(external_code) AND char_length(external_code) BETWEEN 1 AND 40
  )
);

COMMENT ON TABLE public.salary_pay_code_maps IS
  'Pay codes in a sender''s files (PAXml lonart, CSV) mapped to the company''s pay types, kept so the next file from the sender needs no choice; pay_type_id NULL leaves the code''s rows out (lib/salary/pay-import).';

CREATE UNIQUE INDEX salary_pay_code_maps_key
  ON public.salary_pay_code_maps (company_id, source, upper(external_code));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.salary_pay_code_maps TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.salary_pay_code_maps TO authenticated;
-- no-grant: anon on public.salary_pay_code_maps (company payroll settings, never public)

ALTER TABLE public.salary_pay_code_maps ENABLE ROW LEVEL SECURITY;

CREATE POLICY salary_pay_code_maps_select ON public.salary_pay_code_maps
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY salary_pay_code_maps_insert ON public.salary_pay_code_maps
  FOR INSERT WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

CREATE POLICY salary_pay_code_maps_update ON public.salary_pay_code_maps
  FOR UPDATE USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  )
  WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

CREATE POLICY salary_pay_code_maps_delete ON public.salary_pay_code_maps
  FOR DELETE USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  );

-- The table-level writer guard every company-scoped table carries
-- (20260902093000): it also fires inside SECURITY DEFINER bodies.
CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.salary_pay_code_maps
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER set_updated_at_salary_pay_code_maps
  BEFORE UPDATE ON public.salary_pay_code_maps
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_salary_pay_code_maps
  AFTER INSERT OR UPDATE OR DELETE ON public.salary_pay_code_maps
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

NOTIFY pgrst, 'reload schema';
