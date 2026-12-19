import { describe, expect, it } from 'vitest'
import { balanceReadDue, BALANCE_MAX_AGE_MS } from '../balance-due'

const now = Date.parse('2026-12-19T10:00:00Z')
const readAt = (ageMs: number) => new Date(now - ageMs).toISOString()

describe('balanceReadDue', () => {
  it('spares the daily budget in the background until the stored balance is 12 hours old', () => {
    expect(balanceReadDue({ balanceUpdatedAt: readAt(0), personPresent: false, now })).toBe(false)
    expect(balanceReadDue({ balanceUpdatedAt: readAt(BALANCE_MAX_AGE_MS - 1), personPresent: false, now })).toBe(false)
    expect(balanceReadDue({ balanceUpdatedAt: readAt(BALANCE_MAX_AGE_MS), personPresent: false, now })).toBe(true)
  })

  it('reads for a person, however fresh the stored balance is', () => {
    expect(balanceReadDue({ balanceUpdatedAt: readAt(0), personPresent: true, now })).toBe(true)
  })

  it('reads when the stored time says nothing: missing, malformed or in the future', () => {
    for (const balanceUpdatedAt of [null, undefined, '', 'not a time', readAt(-60_000)]) {
      expect(balanceReadDue({ balanceUpdatedAt, personPresent: false, now })).toBe(true)
    }
  })
})
