import { oldestBalanceRead } from '../balance-read-at'
import { describe, expect, it } from 'vitest'
import { compareBooked } from '@/components/common/BookedBalanceMark'
import { balanceLines, listedOrCachedBalance, listedOrCachedSnapshot, skattekontoShownBalance } from '../listed-balance'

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

describe('skattekontoShownBalance', () => {
  it('shows a debt paid from the bank but not yet at Skatteverket as paid, naming Skatteverket\'s figure', () => {
    // Skatteverket still says -500; the payment of 500 left the bank and is not booked yet.
    expect(skattekontoShownBalance({ balance: -500, booked: 20, withUnbooked: 0 })).toEqual({ shown: 0, skatteverket: -500 })
  })

  it('names no second figure when both agree', () => {
    expect(skattekontoShownBalance({ balance: 0, booked: 0, withUnbooked: 0 })).toEqual({ shown: 0, skatteverket: null })
  })

  it('falls back to Skatteverket\'s balance when the unbooked balance was not read', () => {
    expect(skattekontoShownBalance({ balance: -500, booked: 20 })).toEqual({ shown: -500, skatteverket: null })
    expect(skattekontoShownBalance({ balance: -500, booked: 20, withUnbooked: null })).toEqual({ shown: -500, skatteverket: null })
    expect(skattekontoShownBalance(undefined)).toEqual({ shown: null, skatteverket: null })
  })
})

describe('balanceLines', () => {
  it('says the balance once when booked, own and synced agree', () => {
    expect(balanceLines(1000, 1000, 1000.001)).toEqual([{ kind: 'same', amount: 1000 }])
  })

  it('lists all three when any differs', () => {
    expect(balanceLines(20, -500, 0)).toEqual([
      { kind: 'booked', amount: 20 },
      { kind: 'own', amount: -500 },
      { kind: 'synced', amount: 0 },
    ])
  })

  it('leaves synced out when it equals the own balance: nothing is on its way', () => {
    expect(balanceLines(9923.55, 43110.55, 43110.55)).toEqual([
      { kind: 'booked', amount: 9923.55 },
      { kind: 'own', amount: 43110.55 },
    ])
  })

  it('keeps synced when there is no own balance to compare with', () => {
    expect(balanceLines(20, null, 0)).toEqual([{ kind: 'booked', amount: 20 }, { kind: 'synced', amount: 0 }])
  })

  it('lists only the known ones, and never merges them, when one is missing', () => {
    expect(balanceLines(1000, 1000, null)).toEqual([{ kind: 'booked', amount: 1000 }, { kind: 'own', amount: 1000 }])
    expect(balanceLines(null, null, undefined)).toEqual([])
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

it('dates an aggregate using the same refreshed or cached balances that it sums', () => {
  const snapshots = [
    listedOrCachedSnapshot({ balance: 150, booked: 100, balanceAt: '2026-12-20T10:00:00Z' }, { balance: 100, balance_updated_at: '2026-12-18T10:00:00Z' }),
    listedOrCachedSnapshot(undefined, { balance: 50, balance_updated_at: '2026-12-19T10:00:00Z' }),
  ]
  expect(snapshots.reduce((sum, item) => sum + (item.balance ?? 0), 0)).toBe(200)
  expect(oldestBalanceRead(snapshots.map(item => ({ balance_updated_at: item.balanceAt })))).toBe('2026-12-19T10:00:00Z')
})
