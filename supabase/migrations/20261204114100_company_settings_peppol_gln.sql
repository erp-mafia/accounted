-- The company's own GLN (GS1 Global Location Number), Peppol scheme 0088.
--
-- A company whose organisationsnummer is the owner's personnummer (enskild
-- firma) sends its Peppol e-invoices with its GLN as its Peppol id instead
-- of the personnummer, which DIGG advises a sole trader to keep out of
-- Peppol's routing metadata (lib/invoices/peppol-identifiers.ts,
-- peppolSenderParticipant). Other legal forms keep scheme 0007 and their
-- organisationsnummer and never read it. Null: no GLN.
--
-- Sending as a participant is an identity claim, so the GLN is not a
-- setting the company writes: Accounted support sets it with the service
-- role (scripts/peppol/access.ts gln) once it has checked that the GLN is
-- the firm's. No settings door writes it. One GLN belongs to one company.
--
-- Thirteen digits. The GS1 check digit is checked where support sets it and
-- again where the sender is chosen, as Peppol's PEPPOL-COMMON-R040 checks it
-- on every 0088 identifier.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS peppol_gln text;

ALTER TABLE public.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_peppol_gln_format;

ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_peppol_gln_format
  CHECK (peppol_gln IS NULL OR peppol_gln ~ '^[0-9]{13}$');

CREATE UNIQUE INDEX IF NOT EXISTS company_settings_peppol_gln_unique
  ON public.company_settings (peppol_gln)
  WHERE peppol_gln IS NOT NULL;

-- Only the service role (support's operator script) or a direct database
-- session sets or changes the GLN. A signed-in owner or admin may update
-- company_settings through PostgREST under the row's RLS, so the guard sits
-- on the column itself: any other caller that would change peppol_gln is
-- refused, whatever door it came through. A write that leaves it as it was
-- passes. The trusted test is the one the numbering RPCs use: no auth.uid(),
-- and the service role, or a session that is not PostgREST's authenticator.
-- pg-test: tests/pg/company-settings-peppol-gln.pg.test.ts
CREATE OR REPLACE FUNCTION public.company_settings_peppol_gln_service_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_before text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.peppol_gln ELSE NULL END;
BEGIN
  IF NEW.peppol_gln IS NOT DISTINCT FROM v_before THEN
    RETURN NEW;
  END IF;
  IF auth.uid() IS NULL
     AND (
       COALESCE(auth.role(), '') = 'service_role'
       OR (auth.role() IS NULL AND session_user <> 'authenticator')
     ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'peppol_gln is set by Accounted support once it has checked that the GLN is the firm''s'
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.company_settings_peppol_gln_service_only() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS company_settings_peppol_gln_service_only ON public.company_settings;
CREATE TRIGGER company_settings_peppol_gln_service_only
  BEFORE INSERT OR UPDATE OF peppol_gln ON public.company_settings
  FOR EACH ROW EXECUTE FUNCTION public.company_settings_peppol_gln_service_only();
