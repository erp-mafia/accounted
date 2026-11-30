import { describe, expect, it } from 'vitest'
import { feedBookingOnAccount } from '../feed-booking-on-account'

const l = (debit_amount: number, credit_amount = 0) => ({ debit_amount, credit_amount })

describe('feedBookingOnAccount', () => {
  it('is null for a hand-entered verifikat: it names no rows', () => {
    expect(feedBookingOnAccount([], [l(500)], '1686')).toBeNull()
    expect(feedBookingOnAccount(null, [l(500)], '1686')).toBeNull()
  })

  it('reads the rows it names on the account as own_rows', () => {
    const rows = [
      { settlement_account: '1686', amount: 125, currency: 'SEK' },
      { settlement_account: '1686', amount: -3.75, currency: 'SEK' },
    ]
    // Netted on one line, or row by row.
    expect(feedBookingOnAccount(rows, [l(121.25)], '1686')).toBe('own_rows')
    expect(feedBookingOnAccount(rows, [l(125), l(0, 3.75)], '1686')).toBe('own_rows')
    // More than the rows on the account: a period is in it.
    expect(feedBookingOnAccount(rows, [l(500)], '1686')).toBeNull()
  })

  it('reads a transfer booked from rows on another account as mirror', () => {
    const payout = [{ settlement_account: '1930', amount: 800, currency: 'SEK' }]
    expect(feedBookingOnAccount(payout, [l(0, 800)], '1686')).toBe('mirror')
    // A payout that also books the period's sales on 1686, even when it nets to the payout.
    expect(feedBookingOnAccount(payout, [l(0, 925), l(125)], '1686')).toBeNull()
    expect(feedBookingOnAccount(payout, [l(0, 700)], '1686')).toBeNull()
  })

  it('never matches a row in another currency or without an amount', () => {
    expect(feedBookingOnAccount([{ settlement_account: '1930', amount: 80, currency: 'EUR' }], [l(0, 80)], '1686')).toBeNull()
    expect(feedBookingOnAccount([{ settlement_account: '1930', currency: 'SEK' }], [l(0, 80)], '1686')).toBeNull()
  })
})
