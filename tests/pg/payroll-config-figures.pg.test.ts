import { describe, expect, it } from 'vitest'
import { RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR } from '@/lib/bokslut/enskild-firma/rantefordelning-calculator'
import { getCapitalizationThreshold } from '@/lib/bookkeeping/capitalization-limit'
import { getPool } from '@/tests/pg/setup'

/**
 * Every salary_payroll_config row, held to the statutes it comes from.
 *
 * A year's row rests on amounts decided for that year: prisbasbelopp,
 * inkomstbasbelopp, the skiktgräns (each by förordning) and the statslåneränta
 * of 30 November the year before (Riksgälden). Every other figure is a rate in
 * the law text or follows from those amounts by the statute's own formula.
 * The 2026 row was written from Skatteverket's Belopp och procent 2026, and
 * these formulas give it figure for figure: that is what makes them a check
 * on the next year's row.
 *
 * When a year is added: put its decided amounts in DECIDED with the SFS
 * number of each, and every column is checked from there. Never copy last
 * year's row forward.
 */

/** Per year: the förordningar on prisbasbelopp, inkomstbasbelopp and skiktgräns. */
const DECIDED: Record<number, { prisbasbelopp: number; inkomstbasbelopp: number; skiktgrans: number }> = {
  // SFS 2025:872, SFS 2025:1002, SFS 2025:1050
  2026: { prisbasbelopp: 59_200, inkomstbasbelopp: 83_400, skiktgrans: 643_000 },
  // SFS 2026:1779, SFS 2026:1870, SFS 2026:1919
  2027: { prisbasbelopp: 59_600, inkomstbasbelopp: 86_600, skiktgrans: 660_300 },
}

/** Socialavgiftslagen 2 kap. 26 § (Lag 2025:1362) and lagen om allmän löneavgift 3 § (Lag 2025:1360). */
const AVGIFTER = {
  sjukforsakring: 0.0355,
  foraldraforsakring: 0.02,
  alderspension: 0.1021,
  efterlevandepension: 0.003,
  arbetsmarknad: 0.0264,
  arbetsskada: 0.001,
  allmanLoneavgift: 0.1262,
}

/** Socialavgiftslagen 3 kap. 13 § (Lag 2025:1362), before the allmän löneavgift on top. */
const EGENAVGIFTER_EXCLUDING_LONEAVGIFT = 0.1635

/** Lagen (2026:100) applies to pay given out from 2026-04-01 to 2027-09-30. */
const YOUTH_RATE_YEARS = new Set([2026, 2027])

type Row = Record<string, string | number | null>

async function configRows(): Promise<Row[]> {
  const { rows } = await getPool().query<Row>('SELECT * FROM public.salary_payroll_config ORDER BY config_year')
  return rows
}

const num = (row: Row, column: string): number => Number(row[column])
const toNearest = (amount: number, step: number) => Math.round(amount / step) * step
const upToWhole = (amount: number, step: number) => Math.ceil(amount / step) * step
/** Half a rate, in percent "med två decimaler så att övriga decimaler faller bort" (lagen 2026:100 2 §). */
const halved = (rate: number) => Math.floor(Math.round(rate * 10_000) / 2) / 10_000

describe('salary_payroll_config follows the statutes', () => {
  it('has a row for every year with decided amounts, and decided amounts for every row', async () => {
    const years = (await configRows()).map((row) => num(row, 'config_year'))
    expect(years).toEqual(Object.keys(DECIDED).map(Number).sort((a, b) => a - b))
  })

  it('carries each year\'s prisbasbelopp and inkomstbasbelopp, the same prisbasbelopp the bookkeeping uses', async () => {
    for (const row of await configRows()) {
      const year = num(row, 'config_year')
      expect(num(row, 'prisbasbelopp'), `${year}`).toBe(DECIDED[year].prisbasbelopp)
      expect(num(row, 'inkomstbasbelopp'), `${year}`).toBe(DECIDED[year].inkomstbasbelopp)
      // Half a prisbasbelopp is the förbrukningsinventarie threshold (lib/bookkeeping/capitalization-limit.ts).
      expect(num(row, 'prisbasbelopp'), `${year}`).toBe(2 * getCapitalizationThreshold(year)!)
    }
  })

  it('holds the arbetsgivaravgifter and their reductions', async () => {
    const { alderspension, allmanLoneavgift, ...others } = AVGIFTER
    for (const row of await configRows()) {
      const year = num(row, 'config_year')
      const label = `${year}`
      expect(num(row, 'avgifter_sjukforsakring'), label).toBeCloseTo(AVGIFTER.sjukforsakring, 10)
      expect(num(row, 'avgifter_foraldraforsakring'), label).toBeCloseTo(AVGIFTER.foraldraforsakring, 10)
      expect(num(row, 'avgifter_alderspension'), label).toBeCloseTo(alderspension, 10)
      expect(num(row, 'avgifter_efterlevandepension'), label).toBeCloseTo(AVGIFTER.efterlevandepension, 10)
      expect(num(row, 'avgifter_arbetsmarknad'), label).toBeCloseTo(AVGIFTER.arbetsmarknad, 10)
      expect(num(row, 'avgifter_arbetsskada'), label).toBeCloseTo(AVGIFTER.arbetsskada, 10)
      expect(num(row, 'avgifter_allman_loneavgift'), label).toBeCloseTo(allmanLoneavgift, 10)
      const total = Object.values(AVGIFTER).reduce((sum, rate) => sum + rate, 0)
      expect(num(row, 'avgifter_total'), label).toBeCloseTo(total, 10)
      // 2 kap. 27 §: from 67 at the start of the year only the ålderspensionsavgift.
      expect(num(row, 'reduced_avgift_age'), label).toBe(67)
      expect(num(row, 'avgifter_reduced_65plus'), label).toBeCloseTo(alderspension, 10)
      // 2 kap. 14 §: pay under 1 000 kr in a year carries no avgifter.
      expect(num(row, 'avgifter_minimum_annual'), label).toBe(1000)
      // Lagen (2025:1334) 8 §: all but the ålderspensionsavgift is refunded, on up to 35 000 kr a month.
      expect(num(row, 'avgifter_vaxa_stod_rate'), label).toBeCloseTo(alderspension, 10)
      expect(num(row, 'avgifter_vaxa_stod_cap'), label).toBe(35_000)
      if (YOUTH_RATE_YEARS.has(year)) {
        // Lagen (2026:100) 2 §: the whole ålderspensionsavgift, half of every other, up to 25 000 kr a month.
        const youth = alderspension + halved(allmanLoneavgift) + Object.values(others).reduce((sum, rate) => sum + halved(rate), 0)
        expect(num(row, 'avgifter_youth_rate'), label).toBeCloseTo(youth, 10)
        expect(num(row, 'avgifter_youth_salary_cap'), label).toBe(25_000)
      } else {
        expect(row.avgifter_youth_rate, label).toBeNull()
      }
    }
  })

  it('holds egenavgifter, särskild löneskatt and sjuklön', async () => {
    for (const row of await configRows()) {
      const label = `${num(row, 'config_year')}`
      expect(num(row, 'egenavgifter_total'), label).toBeCloseTo(EGENAVGIFTER_EXCLUDING_LONEAVGIFT + AVGIFTER.allmanLoneavgift, 10)
      // Lagen (1991:687) om särskild löneskatt på pensionskostnader 1 §.
      expect(num(row, 'slp_rate'), label).toBeCloseTo(0.2426, 10)
      // Sjuklönelagen 6 §: 80 %, a karensavdrag of 20 % of a week's sjuklön, at most ten in twelve months.
      expect(num(row, 'sjuklon_rate'), label).toBeCloseTo(0.8, 10)
      expect(num(row, 'karensavdrag_factor'), label).toBeCloseTo(0.2, 10)
      expect(num(row, 'max_karensavdrag_per_year'), label).toBe(10)
    }
  })

  it('derives the ceilings and the brytpunkt from the year\'s amounts', async () => {
    for (const row of await configRows()) {
      const year = num(row, 'config_year')
      const { prisbasbelopp, inkomstbasbelopp, skiktgrans } = DECIDED[year]
      // SFB 59 kap. 4 §: pensionsgrundande inkomst up to 7,5 inkomstbasbelopp.
      expect(num(row, 'max_pgi'), `${year}`).toBe(7.5 * inkomstbasbelopp)
      // SFB 25 kap. 5 §: sjukpenninggrundande inkomst up to 10 prisbasbelopp.
      expect(num(row, 'sgi_ceiling'), `${year}`).toBe(10 * prisbasbelopp)
      // IL 65 kap. 5 § skiktgräns plus the grundavdrag above 7,88 prisbasbelopp:
      // 0,293 prisbasbelopp, rounded up to whole hundreds (IL 63 kap. 2-3 §§).
      expect(num(row, 'statlig_skatt_brytpunkt'), `${year}`).toBe(skiktgrans + upToWhole(0.293 * prisbasbelopp, 100))
    }
  })

  it('derives traktamente, kostförmån and the bilförmån rate, and holds milersättning and friskvård', async () => {
    for (const row of await configRows()) {
      const year = num(row, 'config_year')
      const label = `${year}`
      const { prisbasbelopp } = DECIDED[year]
      // IL 12 kap. 11 §: maximibelopp 0,5 % of prisbasbeloppet to the nearest ten;
      // half of it for a half day (14 §) and a night (13 §).
      const maximibelopp = toNearest(0.005 * prisbasbelopp, 10)
      expect(num(row, 'traktamente_heldag'), label).toBe(maximibelopp)
      expect(num(row, 'traktamente_halvdag'), label).toBe(maximibelopp / 2)
      expect(num(row, 'traktamente_natt'), label).toBe(maximibelopp / 2)
      // IL 61 kap. 3 §: 0,52 % of prisbasbeloppet to the nearest five; lunch or middag 40 %, frukost 20 %.
      const fullDay = toNearest(0.0052 * prisbasbelopp, 5)
      expect(num(row, 'kostforman_heldag'), label).toBe(fullDay)
      expect(num(row, 'kostforman_lunch'), label).toBeCloseTo(0.4 * fullDay, 6)
      expect(num(row, 'kostforman_frukost'), label).toBeCloseTo(0.2 * fullDay, 6)
      // IL 61 kap. 5 §: statslåneräntan at the end of November the year before, at least 0,5 %.
      // The same rate as the räntefördelning's for the inkomstår (IL 33 kap. 3 §).
      const slrPct = RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR[year]
      expect(slrPct, `${year}: no statslåneränta in rantefordelning-calculator.ts`).toBeDefined()
      expect(num(row, 'bilforman_slr'), label).toBeCloseTo(Math.max(0.5, slrPct) / 100, 10)
      // IL 12 kap. 5 §: 2,50 kr per km in an own car; förmånsbil 1,20 kr, or 0,95 kr on electricity.
      expect(num(row, 'milersattning_egen_bil'), label).toBe(25)
      expect(num(row, 'milersattning_formansbil_fossil'), label).toBe(12)
      expect(num(row, 'milersattning_formansbil_el'), label).toBe(9.5)
      // Skatteverket's limit for friskvård as a personalvårdsförmån (IL 11 kap. 12 §).
      expect(num(row, 'friskvard_cap'), label).toBe(5000)
    }
  })
})
