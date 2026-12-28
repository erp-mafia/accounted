/**
 * A fiscal year without an IB verifikat of its own opens on the closing
 * balance of the year before it, as that year's own reports show it (ÅRL
 * 2 kap. 4 §), through the app's reports on a real PostgREST.
 *
 * The books are those of tests/pg/opening-balance-chain.pg.test.ts, where the
 * figures are worked out by hand. Here the judge is the year before: its
 * saldobalans, its result carried to the form's closing account
 * (validateBalanceContinuity reads generateTrialBalance and getOpeningBalances).
 */
import { describe, expect, it } from 'vitest'
import { validateBalanceContinuity } from '@/lib/reports/continuity-check'
import { openingBalanceEntryId } from '@/lib/reports/opening-balances'
import { build, SCENARIOS } from '@/tests/pg/opening-balance-chain-books'
import { createToolPgClient } from './client'

describe('a year opens on what the reports of the year before it close with', () => {
  it.each(SCENARIOS)('$name', async (scenario) => {
    const b = await build(scenario)
    const client = createToolPgClient()
    const { data, error } = await client
      .from('fiscal_periods')
      .select('id, period_start, opening_balance_entry_id')
      .eq('company_id', b.companyId)
      .order('period_start')
    if (error) throw error

    let judged = 0
    for (const period of data as Array<{ id: string; period_start: string; opening_balance_entry_id: string | null }>) {
      // A year with an IB verifikat of its own opens on that one.
      if (await openingBalanceEntryId(client, b.companyId, period)) continue
      const check = await validateBalanceContinuity(client, b.companyId, period.id)
      expect(check.discrepancies, period.period_start).toEqual([])
      if (check.previous_period_name !== null) judged += 1
    }
    expect(judged).toBeGreaterThan(0)
  })
})
