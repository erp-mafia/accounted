import { describe, it, expect } from 'vitest'
import { taxPlanningSkill } from '../workflows/tax-planning'
import {
  NEGATIVE_RANTEFORDELNING_ADD_PCT,
  POSITIVE_RANTEFORDELNING_ADD_PCT,
  RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR,
} from '@/lib/bokslut/enskild-firma/rantefordelning-calculator'

// The agent reads the rate table as text; the code holds the statslåneränta
// as numbers. These checks fail when the two drift apart.

const lines = taxPlanningSkill.body.split('\n')

/** The cells after the first one of the table row whose label starts with `label`. */
function cells(label: string): string[] {
  const row = lines.find((line) => line.startsWith(`| ${label}`))
  expect(row, label).toBeDefined()
  return row!.split('|').slice(2, -1).map((cell) => cell.trim())
}

/** "2.88 %" -> 2.88 */
function percent(cell: string): number {
  const match = /^(-?\d+(?:\.\d+)?) %$/.exec(cell)
  expect(match, cell).not.toBeNull()
  return Number(match![1])
}

const years = cells('Parameter').map(Number)

describe('tax-planning rate table agrees with the code', () => {
  it('statslåneräntan and both räntefördelning rates, in every year column', () => {
    const slr = cells('Statslåneränta')
    const positive = cells('Positiv räntefördelning')
    const negative = cells('Negativ räntefördelning')
    years.forEach((year, i) => {
      const slrPct = RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR[year]
      expect(slrPct, `statslåneräntan ${year} in the code`).toBeDefined()
      expect(percent(slr[i]), `statslåneräntan ${year}`).toBe(slrPct)
      expect(percent(positive[i]), `positiv ${year}`).toBeCloseTo(Math.max(0, slrPct) + POSITIVE_RANTEFORDELNING_ADD_PCT, 10)
      expect(percent(negative[i]), `negativ ${year}`).toBeCloseTo(Math.max(0.5, slrPct) + NEGATIVE_RANTEFORDELNING_ADD_PCT, 10)
    })
  })

  it('has a column for the latest year the code knows', () => {
    expect(years).toContain(Math.max(...Object.keys(RANTEFORDELNING_SLR_PCT_BY_INCOME_YEAR).map(Number)))
  })
})
