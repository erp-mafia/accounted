-- A lock supersedes every earlier version still out for signature or signed.
--
-- create_annual_report_version_with_signatures superseded only the row in
-- supersedes_version_id, and create_annual_report_version fills that with the
-- newest row of the period in any status. A draft saved between two locks
-- ("Skapa versionsutkast", the snapshot action of the API or MCP) is that
-- newest row, so the next lock superseded the draft's id, found it a draft
-- and left the earlier locked version as it was: two versions open for
-- signatures in one period. The older one kept taking signatures, could
-- become signed, kept its BankID requests open
-- (cancelSigningForSupersededVersions cancels only superseded versions) and
-- could be picked for filing.
--
-- The lock now supersedes every other ready_for_signature or signed version
-- of the same company and fiscal period, which is what the lock promises: the
-- new version replaces the one before it. Filed and registered versions are
-- left as they are. Nothing else in the function changes; supersedes_version_id
-- keeps its meaning (the row the new one was created after). Periods that
-- already hold two live versions are not repaired here: the application
-- refuses a signature on a version a later lock replaced.

CREATE OR REPLACE FUNCTION public.create_annual_report_version_with_signatures(
  p_company_id uuid,
  p_fiscal_period_id uuid,
  p_schema_version text,
  p_framework text,
  p_status text,
  p_report_data jsonb,
  p_ixbrl_data jsonb,
  p_content_hash text,
  p_taxonomy_version text,
  p_entry_point text,
  p_validation_summary jsonb,
  p_user_id uuid
)
RETURNS SETOF public.annual_report_versions
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  version_row public.annual_report_versions%ROWTYPE;
  live_roster_confirmation timestamptz;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Final annual report versions may only be created by the trusted application service'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_status <> 'ready_for_signature' THEN
    RAISE EXCEPTION 'Signature-bound annual report creation requires ready_for_signature status'
      USING ERRCODE = 'check_violation';
  END IF;

  IF jsonb_typeof(p_report_data) IS DISTINCT FROM 'object'
     OR p_report_data #>> '{fiscal_period,id}' IS DISTINCT FROM p_fiscal_period_id::text
     OR p_report_data ->> 'accounting_framework' IS DISTINCT FROM p_framework THEN
    RAISE EXCEPTION 'Annual report payload does not match its company framework or fiscal period'
      USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_typeof(p_validation_summary) IS DISTINCT FROM 'object'
     OR p_validation_summary -> 'ok' IS DISTINCT FROM 'true'::jsonb
     OR p_validation_summary -> 'error_count' IS DISTINCT FROM '0'::jsonb
     OR p_validation_summary ->> 'stage' IS DISTINCT FROM 'signing'
     OR jsonb_typeof(p_validation_summary -> 'profile') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_validation_summary -> 'disclosures') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_validation_summary -> 'eligibility') IS DISTINCT FROM 'object'
     OR p_validation_summary #>> '{profile,company_id}' IS DISTINCT FROM p_company_id::text
     OR p_validation_summary #>> '{profile,fiscal_period_id}' IS DISTINCT FROM p_fiscal_period_id::text THEN
    RAISE EXCEPTION 'Annual report finalization requires a complete server validation snapshot'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT signer_roster_confirmed_at
  INTO live_roster_confirmation
  FROM public.annual_report_profiles
  WHERE company_id = p_company_id
    AND fiscal_period_id = p_fiscal_period_id;
  IF live_roster_confirmation IS NULL
     OR (p_validation_summary #>> '{profile,signer_roster_confirmed_at}')::timestamptz
        IS DISTINCT FROM live_roster_confirmation THEN
    RAISE EXCEPTION 'Annual report signer roster must be confirmed against the current company representatives'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO version_row
  FROM public.create_annual_report_version(
    p_company_id,
    p_fiscal_period_id,
    p_schema_version,
    p_framework,
    'draft',
    p_report_data,
    p_ixbrl_data,
    p_content_hash,
    p_taxonomy_version,
    p_entry_point,
    p_validation_summary,
    p_user_id
  );

  IF version_row.status = 'draft' THEN
    UPDATE public.annual_report_versions
    SET status = 'ready_for_signature',
        finalized_at = now(),
        finalized_by = p_user_id
    WHERE id = version_row.id
    RETURNING * INTO version_row;

    UPDATE public.annual_report_versions
    SET status = 'superseded'
    WHERE company_id = p_company_id
      AND fiscal_period_id = p_fiscal_period_id
      AND id <> version_row.id
      AND status IN ('ready_for_signature', 'signed');
  END IF;

  IF version_row.status = 'ready_for_signature' THEN
    PERFORM public.prepare_annual_report_signature_slots(
      p_company_id,
      p_fiscal_period_id,
      version_row.id,
      p_user_id
    );
    IF NOT EXISTS (
      SELECT 1
      FROM public.arsredovisning_signature_requests
      WHERE annual_report_version_id = version_row.id
    ) THEN
      RAISE EXCEPTION 'Annual report version requires at least one signer slot'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEXT version_row;
END;
$$;
