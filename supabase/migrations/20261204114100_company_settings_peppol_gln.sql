-- The company's own GLN (GS1 Global Location Number), Peppol scheme 0088.
--
-- A company whose organisationsnummer is the owner's personnummer (enskild
-- firma) sends its Peppol e-invoices with its GLN as its Peppol id instead
-- of the personnummer, which DIGG advises a sole trader to keep out of
-- Peppol's routing metadata (lib/invoices/peppol-identifiers.ts,
-- peppolSenderParticipant). Other legal forms keep scheme 0007 and their
-- organisationsnummer and never read it. Null: no GLN.
--
-- Thirteen digits. The GS1 check digit is checked where the settings are
-- written (UpdateSettingsSchema) and again where the sender is chosen, as
-- Peppol's PEPPOL-COMMON-R040 checks it on every 0088 identifier.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS peppol_gln text;

ALTER TABLE public.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_peppol_gln_format;

ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_peppol_gln_format
  CHECK (peppol_gln IS NULL OR peppol_gln ~ '^[0-9]{13}$');
