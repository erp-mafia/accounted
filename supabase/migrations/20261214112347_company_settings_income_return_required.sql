-- Whether a förening whose duty to file an inkomstdeklaration depends on its
-- income has to file one: the company's own answer.
--
-- Aktiebolag and ekonomiska föreningar always file (SFL 30 kap. 4 § 1). An
-- ideell förening files only when its income says so (30 kap. 4 §):
--   "2. sådana ideella föreningar och registrerade trossamfund som avses i 7
--   kap. 3 § inkomstskattelagen (1999:1229), om intäkterna under
--   beskattningsåret har överstigit grundavdraget enligt 63 kap. 11 § den
--   lagen,
--   3. andra juridiska personer än sådana som avses i 1 och 2, med undantag
--   för dödsbon och svenska handelsbolag, om de skattepliktiga intäkterna
--   under beskattningsåret har uppgått till sammanlagt minst 200 kronor, och
--   4. andra juridiska personer än dödsbon för vilka underlag för statlig
--   fastighetsskatt, kommunal fastighetsavgift, avkastningsskatt på
--   pensionsmedel, särskild löneskatt på pensionskostnader eller riskskatt för
--   kreditinstitut ska fastställas."
-- and tax-free income is not counted (30 kap. 5 §).
--
-- The answer moves the helårsmoms date: 26 kap. 33 b § (the räkenskapsår
-- table) applies only to a juridisk person that "har beskattningsår som
-- redovisningsperiod och ska lämna inkomstdeklaration"; one that need not
-- file declares by the 33 § date, "senast den 26 i andra månaden efter
-- redovisningsperiodens utgång, med undantag för december då deklarationen i
-- stället ska ha kommit in senast den 27". It also names the Inkomstdeklaration
-- 3 deadline: without the duty an allmännyttig förening still files the
-- särskild uppgift with the first page on the same day (33 kap. 3 och 10 §§).
--
-- company_settings.income_return_required: true, the förening files an
-- inkomstdeklaration; false, it does not; NULL, not answered, and the
-- deadlines stay as before. No default: the assessment is the förening's own.
-- Only a form whose duty depends on its income reads it
-- (src/lib/company/forms, incomeReturnDependsOnIncome); no CHECK on
-- entity_type, so correcting the legal form rewrites entity_type alone.
-- company_settings policies and grants cover the new column as they cover the
-- table.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS income_return_required boolean;

COMMENT ON COLUMN public.company_settings.income_return_required IS
  'Whether a förening whose duty depends on its income files an inkomstdeklaration (SFL 30 kap. 4 § 2-4, 5 §): true yes, false no (helårsmoms then takes the 26 kap. 33 § date), NULL not answered.';

NOTIFY pgrst, 'reload schema';
