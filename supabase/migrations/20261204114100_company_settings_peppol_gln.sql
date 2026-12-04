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
