-- =============================================================================
-- salary_payroll_config: the statutory payroll figures for 2027
-- =============================================================================
--
-- Payroll runs, körjournal trips and traktamente dated 2027 look this row up
-- (lib/salary/payroll-config.ts) and are refused without it
-- (SALARY_PAYROLL_CONFIG_MISSING). Payroll is calculated in the payment year,
-- so a January run prepared in December needs it before the year turns.
--
-- Every figure is the law text in force on 2027-01-01 or the government's
-- decision for 2027; a derived figure follows the formula in the statute from
-- those amounts. The same formulas give the 2026 row from 2026's amounts,
-- figure for figure as Skatteverket published them (Belopp och procent 2026).
-- tests/pg/payroll-config-figures.pg.test.ts holds every row to them.
--
-- Decided amounts for 2027:
--   prisbasbelopp 59 600 kr        SFS 2026:1779 1 § (SFB 2 kap. 6-8 §§)
--   inkomstbasbelopp 86 600 kr     SFS 2026:1870 1 § (SFB 58 kap. 26-27 §§)
--   skiktgräns 660 300 kr          SFS 2026:1919 1 § (IL 65 kap. 5 §)
--   statslåneränta 2,88 %          Riksgälden, per 30 November 2026
--
-- Rates, unchanged by any amendment in force 2027-01-01 (the budget bill for
-- 2027, prop. 2026/27:1, changes only the jobbskatteavdrag age):
--   arbetsgivaravgifter 18,80 %    socialavgiftslagen (2000:980) 2 kap. 26 §
--   allmän löneavgift 12,62 %      lagen (1994:1920) om allmän löneavgift 3 §
--   67 år vid årets ingång         SAL 2 kap. 27 §: ålderspensionsavgift only
--   18-22 år vid årets ingång      lagen (2026:100) 2 §: ålderspensionsavgift
--                                  plus half of each other avgift, cut to two
--                                  decimals, on up to 25 000 kr a month; pay
--                                  given out through 2027-09-30 (the engine
--                                  holds that window)
--   växa-stöd                      lagen (2025:1334) 8 §: everything but the
--                                  ålderspensionsavgift is refunded, on up to
--                                  35 000 kr a month
--   under 1 000 kr a year          SAL 2 kap. 14 §
--   egenavgifter 16,35 %           SAL 3 kap. 13 §, plus allmän löneavgift
--   särskild löneskatt 24,26 %     lagen (1991:687) 1 §
--   sjuklön 80 %, karensavdrag 20 %, at most ten in twelve months
--                                  sjuklönelagen (1991:1047) 6 §
--   milersättning 2,50 / 1,20 / 0,95 kr per km
--                                  IL 12 kap. 5 §
--   friskvård 5 000 kr a year      Skatteverket's limit for a personalvårds-
--                                  förmån of mindre värde (IL 11 kap. 12 §)
--
-- Derived from the amounts above:
--   max_pgi 649 500                7,5 inkomstbasbelopp (SFB 59 kap. 4 §)
--   sgi_ceiling 596 000            10 prisbasbelopp (SFB 25 kap. 5 §)
--   brytpunkt 677 800              skiktgräns 660 300 + grundavdrag 17 500
--                                  (0,293 prisbasbelopp rounded up to whole
--                                  hundreds, IL 63 kap. 2-3 §§), for one
--                                  without förhöjt grundavdrag
--   traktamente 300 / 150 / 150    maximibelopp 0,5 % of prisbasbeloppet to
--                                  the nearest ten (IL 12 kap. 11 §), half a
--                                  maximibelopp for a half day and a night
--                                  (12 kap. 13 and 16 §§)
--   kostförmån 310 / 124 / 62      0,52 % of prisbasbeloppet to the nearest
--                                  five, 40 % for lunch or middag, 20 % for
--                                  frukost (IL 61 kap. 3 §)
--   bilförmån statslåneränta       IL 61 kap. 5 §: the rate at the end of
--                                  November the year before, at least 0,5 %

INSERT INTO public.salary_payroll_config (
  config_year,
  avgifter_total, avgifter_alderspension, avgifter_sjukforsakring,
  avgifter_foraldraforsakring, avgifter_efterlevandepension,
  avgifter_arbetsmarknad, avgifter_arbetsskada, avgifter_allman_loneavgift,
  avgifter_reduced_65plus, avgifter_youth_rate, avgifter_youth_salary_cap,
  avgifter_vaxa_stod_rate, avgifter_vaxa_stod_cap, avgifter_minimum_annual,
  egenavgifter_total, slp_rate,
  prisbasbelopp, inkomstbasbelopp, max_pgi, sgi_ceiling, statlig_skatt_brytpunkt,
  traktamente_heldag, traktamente_halvdag, traktamente_natt,
  milersattning_egen_bil, milersattning_formansbil_fossil, milersattning_formansbil_el,
  kostforman_heldag, kostforman_lunch, kostforman_frukost,
  friskvard_cap, bilforman_slr,
  sjuklon_rate, karensavdrag_factor, max_karensavdrag_per_year,
  reduced_avgift_age
) VALUES (
  2027,
  0.3142, 0.1021, 0.0355,
  0.0200, 0.0030,
  0.0264, 0.0010, 0.1262,
  0.1021, 0.2081, 25000,
  0.1021, 35000, 1000,
  0.2897, 0.2426,
  59600, 86600, 649500, 596000, 677800,
  300, 150, 150,
  25, 12, 9.50,
  310, 124, 62,
  5000, 0.0288,
  0.80, 0.20, 10,
  67
)
ON CONFLICT (config_year) DO NOTHING;
