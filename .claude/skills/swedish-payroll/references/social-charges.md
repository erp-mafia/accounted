# Sociala avgifter (Arbetsgivaravgifter)

## Component breakdown

Total: 31.42% (unchanged since 2009). Calculated on full gross with no cap.

| Component | 2024-2025 | 2026-2027 |
|---|---|---|
| Ålderspensionsavgift | 10.21% | 10.21% |
| Sjukförsäkringsavgift | 3.55% | 3.55% |
| Föräldraförsäkringsavgift | 2.60% | 2.00% |
| Efterlevandepensionsavgift | 0.60% | 0.30% |
| Arbetsmarknadsavgift | 2.64% | 2.64% |
| Arbetsskadeavgift | 0.20% | 0.10% |
| Allmän löneavgift | 11.62% | 12.62% |
| **Total** | **31.42%** | **31.42%** |

## Age-based reductions

Check each employee's birth year against calendar year:

- Born 1937 or earlier: 0% (no avgifter)
- Pensionärsåldersgränsen (riktåldern) was 66 in 2024-2025 and rises to 67 from 2026. The reduced rate (only ålderspensionsavgift 10.21%) applies if the person reached the riktålder at year's start. For 2025: born 1938-1958. For 2026: born 1938-1958 (same cohort, since the threshold rose by 1 year alongside the calendar year). For 2027: born 1938-1959.
- Youth discount: the earlier temporary reduction for 19-23-year-olds (2021-2023) has expired.
- New temporary reduction (Apr 1, 2026 to Sep 30, 2027): only ålderspensionsavgift plus half of the other avgifter, 20.81% in total, on salary up to 25,000 SEK/month per individual per calendar month (Lag 2026:100); the part above 25,000 SEK/month is charged at 31.42%. Eligibility: at årets ingång (1 Jan) the employee must have **turned 18 but NOT turned 23**: i.e. ages 18-22 at year start (born 2003-2007 for tax year 2026, 2004-2008 for 2027). Statutory wording: *"personer som vid årets ingång har fyllt 18 men inte 23 år"* (Prop. 2025/26:66 / Lag om särskild beräkning av arbetsgivaravgifter och allmän löneavgift för personer som vid årets ingång har fyllt 18 men inte 23 år). The Riksdag betänkande title "19-23-åringar" describes the during-year age and is NOT the eligibility test: Skatteverket's AGI validator rejects 23-year-olds at year start.

No avgifter required if total annual compensation from a single employer < 1,000 SEK.

## Egenavgifter for sole proprietors

Sole proprietors (enskild firma) pay egenavgifter of 28.97% on business surplus instead of arbetsgivaravgifter.

Key differences from arbetsgivaravgifter:
- Arbetsmarknadsavgift drops to 0.10% (from 2.64%)
- Sjukförsäkringsavgift varies by chosen karens days (default 7 days = 3.64%)

7.5% reduction applies on income up to 200,000 SEK/year (max 15,000 SEK saving) for active businesses with surplus >40,000 SEK.

Passive businesses pay särskild löneskatt at 24.26% instead.

## Key thresholds

| Parameter | 2025 | 2026 | 2027 |
|---|---|---|---|
| Prisbasbelopp (PBB) | 58,800 | 59,200 | 59,600 |
| Inkomstbasbelopp (IBB) | 80,600 | 83,400 | 86,600 |
| Max PGI (7.5 × IBB) | 604,500 | 625,500 | 649,500 |
| Effective pension ceiling (8.07 × IBB) | 650,442 | 673,038 | 698,862 |
| SGI ceiling (10 × PBB) | 588,000 | 592,000 | 596,000 |

## Special reductions

### Växa-stöd (first-employee discount)
Only 10.21% on wages up to 35,000 SEK/month for employments started after 2024-04-30 (cap applies from 2025; 25,000 SEK/month for employments started earlier), for up to 24 consecutive calendar months. Covers up to 2 employees. Applies to enskild firma, handelsbolag or AB with no employees (or only one) since 2024-01-01. Subject to the de minimis ceiling for stöd av mindre betydelse (300,000 EUR over three years). From the January 2026 reporting period, växa-stöd is no longer deducted in the AGI: the employer pays full avgifter and applies to Skatteverket for återbetalning (e-tjänst), no later than one year after the calendar month the application concerns. Approved amounts are credited to the skattekonto.

### Forskningsavdrag (R&D, FoU-avdrag)
Lag (2023:747) 6-8 §§. An avdrag from the employer's avgifter (arbetsgivaravgifter and allmän löneavgift), decided per person and calendar month. The month is the one the pay is paid out in, as for the avgifter: Skatteverket has ruta 470 filled in for every month in which employees did the hours, but no source says in words what holds for pay in arrears (lön i efterskott):

- **Who**: a person who works with systematic and qualified research or development with a commercial purpose, for at least half of the actual working time in the month and at least 15 hours. Actual working time leaves out absence. When the time falls short (holiday, sick or parental leave), the avdrag may still be made if the hours were met in each of the four calendar months before. A month that used this exception does not count, so it is never possible two months in a row (prop. 2013/14:1), and not when the reason is changed duties. The employer must be able to show it, for example with time records.
- **Not**: a person who is 67 or older at the start of the year, or any other pay that carries only the ålderspensionsavgift. Nor management, support, service, maintenance, quality assurance or marketing, ordinary ongoing product development (development must build on research results), or a publicly run project paid with public funds. Skatteverket: the definition is narrower than what business usually calls FoU.
- **How much**: 20 % of the person's avgiftsunderlag. The avgift never goes below the ålderspensionsavgift (10.21 %), so at 20.81 % (the 2026-2027 youth rate) at most 10.60 % can be taken on that part.
- **Cap**: 3,000,000 SEK per calendar month for all persons together. Companies in the same koncern share it.
- **Order**: with regionalt stöd too (lag 2001:1170 7 §), the FoU-avdrag comes first and regionalt stöd takes what is left above the floor.
- **AGI**: ruta 470 (underlag, FK470 UlagFoU) and ruta 475 (avdrag, FK475 AvdragFoU), both or neither. Ruta 487 (summa arbetsgivaravgifter) is after the avdrag. Gross pay, tax and net pay do not change, and nothing is reported per person.
- **Booking**: credit 7510 and reduce 2731 by the same amount, so 2731 equals ruta 487.
- **Växa-stöd**: an FoU-avdrag makes the växa-stöd refund lower, since less avgift was paid.

Example: 50,000 SEK at 31.42 % gives 15,710 in avgifter, less 10,000 = 5,710. In Accounted the rule lives in `src/lib/salary/rd-deduction.ts`.
