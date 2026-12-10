-- =============================================================================
-- ku_file_identifiers: the kontrolluppgifter a downloaded KU31 or KU20 file
-- carried, so a later file can withdraw those that no longer hold.
--
-- Skatteverket tells one kontrolluppgift from another by five identifiers:
-- the KU type, the uppgiftslämnare (FK201), the inkomstår (FK203), who it
-- concerns (FK215) and the specifikationsnummer (FK570) (Teknisk beskrivning
-- for kontrolluppgifter, "Identifikatorer"). A file sent again with the same
-- identifiers replaces a kontrolluppgift; one the new file no longer carries
-- stays at Skatteverket and is pre-filled in the recipient's inkomstdeklaration.
-- So one filed and no longer valid (a cancelled dividend, a recipient who
-- dropped out, a corrected personnummer, which makes "en helt ny
-- kontrolluppgift") is removed by a borttag: the identifiers as on the
-- original, FK205 and no other field ("Så rättar du en kontrolluppgift";
-- "Borttag av inlämnad KU").
--
-- The product sees what was downloaded, not what was uploaded: every
-- identifier a downloaded file carried is kept here, every later file
-- withdraws each one it no longer carries, and an owner or administrator can
-- say the file that carried it was never filed (never_filed_at), so no
-- borttag goes out for it.
--
-- FK215 is kept as party_person_private keeps a personnummer: AES-256-GCM
-- (BANKID_ENCRYPTION_KEY), the keyed HMAC to compare without decrypting, and
-- the masked form; a corrected personnummer is gone from the register, and
-- the borttag needs the old one. Service role only, no audit trigger
-- (audit_log copies whole rows).
--
-- Files downloaded before this table are known only by their field 570 per
-- recipient (ku31_specification_numbers, ku20_specification_numbers, handed
-- out on the way to a file). The backfill at the end records each with the
-- recipient's personnummer as the register holds it now: a KU31 year only
-- once a file was made (ku31_filings.last_generated_at), a KU20 year from its
-- numbers alone (KU20 keeps no such stamp).
--
-- pg-test: tests/pg/ku-file-identifiers.pg.test.ts
-- =============================================================================

SELECT set_config('lock_timeout', '5s', true);

CREATE TABLE IF NOT EXISTS public.ku_file_identifiers (
  id                      uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  company_id              uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  form                    text NOT NULL CHECK (form IN ('KU20', 'KU31')),
  income_year             integer NOT NULL CHECK (income_year BETWEEN 2000 AND 2099),
  -- FK215 as the file carried it (12 digits: personnummer or samordningsnummer).
  personnummer_encrypted  bytea NOT NULL,
  personnummer_hmac       text NOT NULL CHECK (personnummer_hmac ~ '^[0-9a-f]{64}$'),
  personnummer_masked     text NOT NULL CHECK (personnummer_masked ~ '^X{6,8}-[0-9]{4}$'),
  -- FK570.
  specification_number    bigint NOT NULL CHECK (specification_number BETWEEN 1 AND 9999999999),
  -- Who the register named when the file was made; the party may be gone since.
  party_id                uuid REFERENCES public.parties(id) ON DELETE SET NULL,
  recipient_name          text NOT NULL DEFAULT '' CHECK (length(recipient_name) <= 200),
  -- The last download that carried it as a kontrolluppgift, and the last that carried its borttag.
  last_in_file_at         timestamptz NOT NULL DEFAULT now(),
  withdrawn_in_file_at    timestamptz,
  -- An owner or administrator said the file that carried it was never filed: no borttag for it.
  never_filed_at          timestamptz,
  never_filed_by          uuid REFERENCES auth.users(id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ku_file_identifiers_one_per_kontrolluppgift
    UNIQUE (company_id, form, income_year, personnummer_hmac, specification_number),
  CONSTRAINT ku_file_identifiers_never_filed_by_whom
    CHECK ((never_filed_at IS NULL) = (never_filed_by IS NULL))
);

COMMENT ON TABLE public.ku_file_identifiers IS
  'Per KU31 or KU20 kontrolluppgift a downloaded file carried: its identifiers (FK215 encrypted, keyed HMAC and masked; FK570) and when, so the next file withdraws with a borttag (FK205) each one it no longer carries, unless a person said that file was never filed. Service role only, no audit trigger (audit_log copies whole rows).';

CREATE INDEX IF NOT EXISTS ku_file_identifiers_company_year
  ON public.ku_file_identifiers (company_id, form, income_year);
CREATE INDEX IF NOT EXISTS ku_file_identifiers_party
  ON public.ku_file_identifiers (party_id)
  WHERE party_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ku_file_identifiers_never_filed_by
  ON public.ku_file_identifiers (never_filed_by)
  WHERE never_filed_by IS NOT NULL;

ALTER TABLE public.ku_file_identifiers ENABLE ROW LEVEL SECURITY;
-- No policy: the service role only.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ku_file_identifiers TO service_role;
-- no-grant: anon on public.ku_file_identifiers (personnummer ciphertext; service role only)
-- no-grant: authenticated on public.ku_file_identifiers (personnummer ciphertext; service role only)

DROP TRIGGER IF EXISTS ku_file_identifiers_block_migration_reset_source_mutation ON public.ku_file_identifiers;
CREATE TRIGGER ku_file_identifiers_block_migration_reset_source_mutation
  BEFORE INSERT OR UPDATE OR DELETE ON public.ku_file_identifiers
  FOR EACH ROW EXECUTE FUNCTION public.block_migration_reset_source_mutation();

DROP TRIGGER IF EXISTS set_updated_at_ku_file_identifiers ON public.ku_file_identifiers;
CREATE TRIGGER set_updated_at_ku_file_identifiers
  BEFORE UPDATE ON public.ku_file_identifiers
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- The files downloaded before this table. An archived migration reset source
-- is left alone: its records are immutable (block_migration_reset_source_mutation).
-- backfill:begin
INSERT INTO public.ku_file_identifiers (
  company_id, form, income_year, personnummer_encrypted, personnummer_hmac,
  personnummer_masked, specification_number, party_id, recipient_name, last_in_file_at
)
SELECT s.company_id, 'KU31', s.income_year, p.personnummer_encrypted, p.personnummer_hmac,
       p.personnummer_masked, s.specification_number, s.party_id, left(pa.display_name, 200), s.created_at
  FROM public.ku31_specification_numbers s
  JOIN public.ku31_filings f
    ON f.company_id = s.company_id AND f.income_year = s.income_year AND f.last_generated_at IS NOT NULL
  JOIN public.party_person_private p
    ON p.party_id = s.party_id AND p.company_id = s.company_id AND p.personnummer_encrypted IS NOT NULL
  JOIN public.parties pa ON pa.id = s.party_id
 WHERE NOT EXISTS (SELECT 1 FROM public.company_migration_resets r WHERE r.source_company_id = s.company_id)
UNION ALL
SELECT s.company_id, 'KU20', s.income_year, p.personnummer_encrypted, p.personnummer_hmac,
       p.personnummer_masked, s.specification_number, s.party_id, left(pa.display_name, 200), s.created_at
  FROM public.ku20_specification_numbers s
  JOIN public.party_person_private p
    ON p.party_id = s.party_id AND p.company_id = s.company_id AND p.personnummer_encrypted IS NOT NULL
  JOIN public.parties pa ON pa.id = s.party_id
 WHERE NOT EXISTS (SELECT 1 FROM public.company_migration_resets r WHERE r.source_company_id = s.company_id)
ON CONFLICT ON CONSTRAINT ku_file_identifiers_one_per_kontrolluppgift DO NOTHING;
-- backfill:end

NOTIFY pgrst, 'reload schema';
