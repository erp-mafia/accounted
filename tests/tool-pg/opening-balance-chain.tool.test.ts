/**
 * A fiscal year without an IB verifikat of its own opens on the closing
 * balance of the year before it, as that year's own reports show it (ÅRL
 * 2 kap. 4 §), through the app's reports on a real PostgREST
 * (migration 20261230070916).
 *
 * The books are those of tests/pg/opening-balance-chain.pg.test.ts, where the
 * figures are worked out by hand, and random ones. Here the judge is the year
 * before: its saldobalans, its result carried to the form's closing account
 * (validateBalanceContinuity reads generateTrialBalance and getOpeningBalances).
 */
import { describe, expect, it } from 'vitest'
import { addDaysIso } from '@/lib/dates/iso'
import { validateBalanceContinuity } from '@/lib/reports/continuity-check'
import { openingBalanceEntryId } from '@/lib/reports/opening-balances'
import { build, randomBooks, SCENARIOS, type Books } from '@/tests/pg/opening-balance-chain-books'
import { createToolPgClient } from './client'

interface Period {
  id: string
  period_start: string
  period_end: string
  opening_balance_entry_id: string | null
}

async function judge(b: Books): Promise<void> {
  const client = createToolPgClient()
  const { data, error } = await client
    .from('fiscal_periods')
    .select('id, period_start, period_end, opening_balance_entry_id')
    .eq('company_id', b.companyId)
    .order('period_start')
  if (error) throw error
  const periods = data as Period[]
  const opensOn = new Map<string, string | null>()
  for (const period of periods) {
    opensOn.set(period.id, await openingBalanceEntryId(client, b.companyId, period))
  }

  let judged = 0
  let earlierPoints = false
  for (const [index, period] of periods.entries()) {
    const points = period.opening_balance_entry_id !== null
    const follows = index > 0 && addDaysIso(periods[index - 1].period_end, 1) === period.period_start
    // A year that points at an IB verifikat opens on that one. One that has
    // an IB verifikat it does not point at opens some accounts on it, unless
    // an earlier year points at one and the year before is there.
    if (!points && ((earlierPoints && follows) || !opensOn.get(period.id))) {
      const check = await validateBalanceContinuity(client, b.companyId, period.id)
      expect(check.discrepancies, period.period_start).toEqual([])
      if (check.previous_period_name !== null) judged += 1
    }
    earlierPoints ||= points
  }
  expect(judged).toBeGreaterThan(0)

  // The database and the reports name the same IB verifikat for each year.
  const { data: years, error: yearsError } = await client.rpc('prior_opening_balance_years', {
    p_company_id: b.companyId,
    p_period_start: '2100-01-01',
  })
  if (yearsError) throw yearsError
  const named = years as Array<{ fiscal_period_id: string; opening_entry_id: string | null }>
  expect(named.length).toBeGreaterThan(0)
  for (const year of named) {
    expect(year.opening_entry_id).toBe(opensOn.get(year.fiscal_period_id))
  }
}

describe('a year opens on what the reports of the year before it close with', () => {
  it.each(SCENARIOS)('$name', async (scenario) => {
    await judge(await build(scenario))
  })

  it.each(Array.from({ length: 16 }, (_, i) => i + 1))('random books %i', async (seed) => {
    await judge(await randomBooks(seed))
  })
})
