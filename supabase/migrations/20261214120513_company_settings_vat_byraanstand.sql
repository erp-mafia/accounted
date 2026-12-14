-- Byråanstånd for an enskild firma's helårsmoms.
--
-- A fysisk person whose helårsmoms is due with the income return (SFL 26
-- kap. 33 a §, 12 May) and who uses a byrå for deklarationshjälp gets anstånd
-- to 26 June: "Anstånd med att lämna mervärdesskattedeklaration ska beviljas
-- för fysiska personer och dödsbon som ska lämna mervärdesskattedeklaration i
-- enlighet med 26 kap. 33 a § och som anlitar deklarationshjälp, om hjälpen
-- lämnas i en näringsverksamhet. ... Anstånd enligt första stycket får
-- beviljas längst till och med den 26 juni." (36 kap. 6 §). With EU trade
-- 33 a § does not apply, so neither does the anstånd. Skatteverket (När ska
-- jag deklarera moms?): "Även om du har byråanstånd räknas kostnadsränta på
-- moms att betala från dagen efter ordinarie inlämningsdatum 12 maj."
--
-- company_settings.vat_byraanstand: true, the byrå has byråanstånd for the
-- firm; false or NULL, it has not (the 12 May date, as before). Only the
-- enskild firma's helårsmoms reads it (src/lib/tax/deadline-config.ts);
-- company_settings policies and grants cover the new column as they cover
-- the table.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS vat_byraanstand boolean;

COMMENT ON COLUMN public.company_settings.vat_byraanstand IS
  'Byråanstånd for an enskild firma''s helårsmoms (SFL 36 kap. 6 §): true moves the 26 kap. 33 a § date (12 May) to 26 June, without EU trade only. NULL or false: none.';

NOTIFY pgrst, 'reload schema';
