import { describe, expect, it } from 'vitest'
import { compareBooked } from '@/components/common/BookedBalanceMark'
import { listedOrCachedBalance } from '../listed-balance'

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
