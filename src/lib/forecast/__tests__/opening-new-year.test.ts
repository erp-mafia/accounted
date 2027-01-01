/**
 * Where the forecast starts for a company whose bank reports no balance: the
 * booked one. Read on the in-memory company of the measure tests, so the
 * measure behind it runs for real.
 */
import { describe, expect, it } from 'vitest'
import { createFakeLedger } from '@/lib/measures/__tests__/fake-ledger'
import { CO, fixtureData } from '@/lib/measures/__tests__/fixtures'
import { loadOpening } from '../adapters/opening'

describe('loadOpening without a balance from the bank', () => {
  it('starts from the booked balance on New Year\'s Day as on the day before, when the new year is not opened', async () => {
    const supabase = createFakeLedger(fixtureData()).supabase
    const before = await loadOpening(supabase, CO, '2026-12-31')
    expect(before.opening).toMatchObject({ source: 'booked', as_of: '2026-12-31' })
    expect(before.opening.amount).toBeGreaterThan(0)

    const after = await loadOpening(supabase, CO, '2027-01-01')
    expect(after.opening).toMatchObject({ source: 'booked', amount: before.opening.amount })
    expect(after.caveats.map((c) => c.code)).toEqual(before.caveats.map((c) => c.code))
  })

  it('is unknown before the company\'s first year', async () => {
    const { opening } = await loadOpening(createFakeLedger(fixtureData()).supabase, CO, '2025-12-31')
    expect(opening).toMatchObject({ source: 'unknown', amount: 0 })
  })
})
