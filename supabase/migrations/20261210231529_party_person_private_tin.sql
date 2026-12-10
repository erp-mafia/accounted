-- A person's foreign tax identification number (TIN) and the country that
-- issued it, for the kontrolluppgifter of a recipient who lives abroad.
--
-- SFF (2011:1261) 11 c §: a kontrolluppgift under 17 and 19-21 kap. SFL
-- "ska även innehålla uppgift om utländskt skatteregistreringsnummer eller
-- motsvarande för den som kontrolluppgiften lämnas för om denne är
-- obegränsat skattskyldig i Sverige och har hemvist i en annan stat eller
-- jurisdiktion". Skatteverket's field list for KU20 and KU31: TIN (field 252,
-- Text20B) and Landskod TIN (field 076, a two-letter country code), each
-- requiring the other (controls 045 and 066).
--
-- Service role only, like the rest of party_person_private. Not an aktiebok
-- particular (ABL 5:5), so party_person_private_keep_replaced() does not keep
-- a replaced TIN.

ALTER TABLE public.party_person_private
  ADD COLUMN IF NOT EXISTS tin text NULL,
  ADD COLUMN IF NOT EXISTS tin_country text NULL;

ALTER TABLE public.party_person_private
  DROP CONSTRAINT IF EXISTS party_person_private_tin_length;
ALTER TABLE public.party_person_private
  ADD CONSTRAINT party_person_private_tin_length
  CHECK (tin IS NULL OR char_length(tin) BETWEEN 1 AND 20);

ALTER TABLE public.party_person_private
  DROP CONSTRAINT IF EXISTS party_person_private_tin_country_code;
ALTER TABLE public.party_person_private
  ADD CONSTRAINT party_person_private_tin_country_code
  CHECK (tin_country IS NULL OR tin_country ~ '^[A-Z]{2}$');

COMMENT ON COLUMN public.party_person_private.tin IS
  'Foreign tax identification number (TIN), at most 20 characters: KU field 252, for a recipient living abroad (SFF 11 c §).';
COMMENT ON COLUMN public.party_person_private.tin_country IS
  'The country that issued the TIN, ISO 3166-1 alpha-2: KU field 076 (Landskod TIN).';
