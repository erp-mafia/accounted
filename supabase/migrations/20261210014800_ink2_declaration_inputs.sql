-- =============================================================================
-- ink2_declaration_inputs: what an aktiebolag or ekonomisk förening states
-- for its INK2 that the books cannot show, one row per räkenskapsår
--
-- field_values holds the user's answer or confirmed figure per Skatteverket
-- field code: a ticked box ({"8040": true}) or whole kronor ({"8022": 10000}).
-- The first use is the upplysning om årsredovisningen (SFL 31 kap. 9 §):
-- whether the årsbokslut or årsredovisning was prepared with an
-- uppdragstagare, INK2S 8040 (ja) or 8041 (nej).
--
-- The CHECK holds the shape. Which codes may be entered, and for which
-- edition of the blankett, is checked by the app against the INK2 field
-- table. Mutable while the return is prepared, also after the year is closed
-- (the declaration is made after bokslut); the audit trigger keeps every
-- change in audit_log.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.ink2_declaration_field_values_valid(p_values jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_values) IS DISTINCT FROM 'object' THEN false
    ELSE (SELECT count(*) FROM jsonb_object_keys(p_values)) <= 100
      AND NOT EXISTS (
        SELECT 1
          FROM jsonb_each(p_values) AS e
         WHERE e.key !~ '^[0-9]{4}$'
            OR NOT CASE jsonb_typeof(e.value)
                 WHEN 'number' THEN
                   (e.value::text)::numeric = trunc((e.value::text)::numeric)
                   AND abs((e.value::text)::numeric) <= 999999999999
                 WHEN 'boolean' THEN (e.value::text)::boolean
                 ELSE false
               END
      )
  END
$$;

COMMENT ON FUNCTION public.ink2_declaration_field_values_valid(jsonb) IS
  'CHECK helper for ink2_declaration_inputs.field_values: an object of four-digit field codes to whole kronor or a ticked box (true).';

CREATE TABLE public.ink2_declaration_inputs (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  fiscal_period_id uuid NOT NULL,
  field_values jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT ink2_declaration_inputs_field_values_check
    CHECK (public.ink2_declaration_field_values_valid(field_values)),
  updated_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ink2_declaration_inputs_period_key UNIQUE (company_id, fiscal_period_id),
  -- The period must be the same company's (fiscal_periods_id_company_id_key).
  CONSTRAINT ink2_declaration_inputs_fiscal_period_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE
);

COMMENT ON TABLE public.ink2_declaration_inputs IS
  'Per räkenskapsår: the answers and confirmed figures of an aktiebolag''s or ekonomisk förening''s INK2 that the books cannot show, by Skatteverket field code.';

CREATE INDEX idx_ink2_declaration_inputs_fiscal_period
  ON public.ink2_declaration_inputs (fiscal_period_id);

ALTER TABLE public.ink2_declaration_inputs ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ink2_declaration_inputs TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.ink2_declaration_inputs TO authenticated;
-- no-grant: anon on public.ink2_declaration_inputs (a company's tax return inputs; no public surface reads them)

-- Members read; a writing member records in their own name. No DELETE
-- policy: the inputs are cleared by saving empty values, never erased.
-- UPDATE needs write access to the row's own company in USING as well: the
-- writer-role trigger reads NEW.company_id, so a viewer of one company who
-- writes in another could otherwise move a row away (as fixed for
-- ne_declaration_inputs in 20261122121500).
CREATE POLICY "view own-company ink2_declaration_inputs"
  ON public.ink2_declaration_inputs FOR SELECT
  USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY "insert own-company ink2_declaration_inputs"
  ON public.ink2_declaration_inputs FOR INSERT
  WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
    AND updated_by = auth.uid()
  );

CREATE POLICY "update own-company ink2_declaration_inputs"
  ON public.ink2_declaration_inputs FOR UPDATE
  USING (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
  )
  WITH CHECK (
    company_id IN (SELECT public.user_company_ids())
    AND public.caller_can_write_company(company_id)
    AND updated_by = auth.uid()
  );

CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.ink2_declaration_inputs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

-- A row stays on its company and räkenskapsår: an update changes the answers
-- only, also for a writer in two companies and for the service role, which
-- RLS does not see. So each company's audit_log holds the whole history of
-- its own rows (as journal_entry_eu_buyers, 20261208150000).
CREATE OR REPLACE FUNCTION public.ink2_declaration_inputs_stay_put()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.fiscal_period_id IS DISTINCT FROM OLD.fiscal_period_id THEN
    RAISE EXCEPTION 'ink2_declaration_inputs: a row stays on its company and räkenskapsår'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.ink2_declaration_inputs_stay_put() IS
  'Trigger: an ink2_declaration_inputs row never moves to another company or räkenskapsår.';

CREATE TRIGGER ink2_declaration_inputs_stay_put
  BEFORE UPDATE ON public.ink2_declaration_inputs
  FOR EACH ROW EXECUTE FUNCTION public.ink2_declaration_inputs_stay_put();

-- Archived migration-reset source companies are static (20260818084050).
CREATE TRIGGER ink2_declaration_inputs_block_migration_reset_source_mutation
  BEFORE INSERT OR UPDATE OR DELETE ON public.ink2_declaration_inputs
  FOR EACH ROW EXECUTE FUNCTION public.block_migration_reset_source_mutation();

CREATE TRIGGER set_updated_at_ink2_declaration_inputs
  BEFORE UPDATE ON public.ink2_declaration_inputs
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_ink2_declaration_inputs
  AFTER INSERT OR UPDATE OR DELETE ON public.ink2_declaration_inputs
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

NOTIFY pgrst, 'reload schema';
