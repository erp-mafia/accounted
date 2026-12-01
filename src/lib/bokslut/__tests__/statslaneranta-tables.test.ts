/**
 * Statslåneräntan per 30 November is entered in three tables, each with its
 * own floor and key: the schablonintäkt on periodiseringsfonder (IL 30 kap.
 * 6 a §, at least 0,5 %, keyed by the year the beskattningsår ends), the
 * räntefördelning (IL 33 kap. 3 §, the raw rate, keyed by inkomstår) and the
 * K10 parameters (IL 57 kap. 8 §, keyed by inkomstår). A new year's rate goes
 * into all three at once: these checks fail when one is left behind or two
 * disagree.
 */
import { describe, expect, it } from 'vitest'
import { getSchablonintaktRate } from '../reserves/periodiseringsfond-service'
import { RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR } from '../enskild-firma/rantefordelning-calculator'
import { k10Parameters, supportedK10Years } from '@/lib/bolaget/owner-tax/k10-parameters'

const years = Object.keys(RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR).map(Number)
const latest = Math.max(...years)

describe('statslåneräntan per 30 November, in every table that holds it', () => {
  it('the schablonintäkt table holds the same rate, floored at 0,5 %', () => {
    for (const year of years) {
      const slrPct = RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR[year]
      expect(getSchablonintaktRate(year), String(year)).toBeCloseTo(Math.max(0.5, slrPct) / 100, 10)
    }
  })

  it('the K10 parameters hold the same rate for every inkomstår they cover', () => {
    for (const year of supportedK10Years()) {
      expect(k10Parameters(year)?.slr_percent, String(year)).toBe(RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR[year])
    }
  })

  it('all three end on the same year', () => {
    expect(Math.max(...supportedK10Years())).toBe(latest)
    expect(() => getSchablonintaktRate(latest + 1)).toThrow()
  })
})
