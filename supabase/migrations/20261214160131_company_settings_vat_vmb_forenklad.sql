-- Whether the company applies förenklad vinstmarginalbeskattning: the
-- company's own answer, which decides whether a VMB excess is carried into the
-- next period's ruta 07.
--
-- ML 2023:200 20 kap. 14 § första stycket: "När flera varor köps eller säljs
-- samtidigt utan att de enskilda varornas pris är känt, utgörs
-- beskattningsunderlaget av den sammanlagda vinstmarginalen för sådana varor,
-- minskad med den mervärdesskatt som hänför sig till vinstmarginalen, under
-- redovisningsperioden ... Om olika skattesatser är tillämpliga, ska
-- beskattningsunderlaget fördelas efter skattesats."
-- 15 §: "Om värdet av inköp av varor som avses i 14 § under en
-- redovisningsperiod överstiger värdet av försäljningar av sådana varor under
-- perioden, får det överskjutande beloppet läggas till värdet av inköpen under
-- en efterföljande period, om beskattningsunderlaget bestäms enligt 14 § första
-- eller andra stycket och inköpen är hänförliga till samma skattesats."
-- Under the normal rules a loss is never set off (13 §): "Om inköpspriset för
-- en vara överstiger försäljningspriset för varan, får skillnaden räknas av mot
-- vinst som uppkommit vid försäljning av andra varor bara i det fall som avses
-- i 14 §."
--
-- company_settings.vat_vmb_forenklad: true, the company applies förenklad VMB
-- on its VMB accounts, and the momsdeklaration adds a period's purchases above
-- its sales, per momssats, to the next period's purchases
-- (src/lib/reports/vat-vmb-forenklad.ts); false, it does not; NULL, not
-- answered. No default: the assessment is the company's own. False and NULL
-- keep ruta 07 at 0 for a negative margin, the amount shown, as before.
-- company_settings policies and grants cover the new column as they cover the
-- table.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS vat_vmb_forenklad boolean;

COMMENT ON COLUMN public.company_settings.vat_vmb_forenklad IS
  'Whether the company applies förenklad vinstmarginalbeskattning (ML 2023:200 20 kap. 14 §) on its VMB accounts: true carries a period''s VMB purchases above its sales into the next period''s purchases, per momssats (20 kap. 15 §); false does not; NULL not answered.';

NOTIFY pgrst, 'reload schema';
