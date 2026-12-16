import { describe, expect, it } from 'vitest'
import { syncSummary, vatUnclearCount } from '../lib/settings-actions'

const payload = (transactions: Record<string, unknown>) => ({ success: true, transactions })

describe('syncSummary', () => {
  it('counts the new rows, and the orders without a VAT split beside them', () => {
    const outcome = syncSummary(payload({ fetched: 4, inserted: 3, errors: 0, vatUnclear: 1 }))
    expect(outcome).toMatchObject({ reason: 'feed', values: { fetched: 4, imported: 3, vatUnclear: 1 } })
    expect(vatUnclearCount(outcome)).toBe(1)
  })

  it.each([
    [{ fetched: 0 }, 'empty'],
    [{ fetched: 2, errors: 1 }, 'errors'],
    [{ fetched: 2, deadlineReached: true }, 'partial'],
    [{ revoked: true }, 'revoked'],
  ])('reads %j as %s', (transactions, reason) => {
    expect(syncSummary(payload(transactions)).reason).toBe(reason)
  })

  it('has no count to add when the outcome has none', () => {
    expect(vatUnclearCount(syncSummary(null))).toBe(0)
    expect(vatUnclearCount(syncSummary(payload({ fetched: 0 })))).toBe(0)
  })
})
