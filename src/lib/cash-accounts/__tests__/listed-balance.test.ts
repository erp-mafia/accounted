import { describe, expect, it } from 'vitest'
import { compareBooked } from '@/components/common/BookedBalanceMark'
import { listedOrCachedBalance, listedOrCachedSnapshot } from '../listed-balance'

describe('listedOrCachedBalance', () => {
  it('takes the listed balance over a stale cached one, so a newer inflow is not shown as a match', () => {
    // Another tab synced an inflow of 50: the listed entry has it, the cash-account cache does not.
    const listed = { balance: 150, booked: 100 }
    const shown = listedOrCachedBalance(listed, 100)
    expect(shown).toBe(150)
    expect(compareBooked(shown, listed.booked, String)?.matches).toBe(false)
  })

  it('keeps the listed entry when it has no balance, rather than comparing the cache with its booked figure', () => {
    expect(listedOrCachedBalance({ balance: null, booked: 100 }, 100)).toBeNull()
  })

  it('uses the cached balance until the listed entry arrives', () => {
    expect(listedOrCachedBalance(undefined, 100)).toBe(100)
    expect(listedOrCachedBalance(undefined, undefined)).toBeNull()
  })
})

describe('balance read time follows its amount', () => {
  const cached = { balance: 100, balance_updated_at: '2026-12-19T10:00:00Z' }
  it('uses the refreshed amount and time while the account cache is stale', () => {
    expect(listedOrCachedSnapshot({ balance: 150, booked: 100, balanceAt: '2026-12-20T10:00:00Z' }, cached))
      .toEqual({ balance: 150, balanceAt: '2026-12-20T10:00:00Z' })
  })
  it('does not attach the cache time to an undated or empty refreshed balance', () => {
    expect(listedOrCachedSnapshot({ balance: null, booked: 100 }, cached)).toEqual({ balance: null, balanceAt: null })
    expect(listedOrCachedSnapshot({ balance: 150, booked: 100 }, cached)).toEqual({ balance: 150, balanceAt: null })
  })
  it('uses the cached pair before a refresh arrives', () => {
    expect(listedOrCachedSnapshot(undefined, cached)).toEqual({ balance: 100, balanceAt: cached.balance_updated_at })
  })
})
