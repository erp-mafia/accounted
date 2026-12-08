import { describe, expect, it } from 'vitest'
import { byPaymentDay, debitTotals } from '../payment-order-status'

describe('Planerade reads as when money leaves the account', () => {
  it('sorts by payment day, the earliest first, whatever order the payments were created in', () => {
    // Newest created first, as the list arrives: 16/12, 16/12, 21/12, 11/12, 23/12, 11/12.
    const days = ['2026-12-16', '2026-12-16', '2026-12-21', '2026-12-11', '2026-12-23', '2026-12-11']
    const orders = days.map((d, i) => ({ id: `o${i}`, requested_execution_date: d }))
    const sorted = byPaymentDay(orders)
    expect(sorted.map((o) => o.requested_execution_date)).toEqual([
      '2026-12-11',
      '2026-12-11',
      '2026-12-16',
      '2026-12-16',
      '2026-12-21',
      '2026-12-23',
    ])
    // Payments on the same day keep the order the list came in.
    expect(sorted.map((o) => o.id)).toEqual(['o3', 'o5', 'o0', 'o1', 'o2', 'o4'])
    // The list itself is left as it was.
    expect(orders.map((o) => o.id)).toEqual(['o0', 'o1', 'o2', 'o3', 'o4', 'o5'])
  })

  it('sums the kronor to the öre', () => {
    const totals = debitTotals([
      { amount: 0.1, currency: 'SEK' },
      { amount: 0.2, currency: 'SEK' },
      { amount: 1250, currency: 'SEK' },
    ])
    expect(totals).toEqual([{ currency: 'SEK', amount: 1250.3 }])
  })

  it('counts a payment abroad as the kronor its quote debits, the fee included, not its own currency', () => {
    const totals = debitTotals([
      { amount: 1000, currency: 'SEK' },
      { amount: 100, currency: 'EUR', fx_total_amount: 1162.45 },
    ])
    expect(totals).toEqual([{ currency: 'SEK', amount: 2162.45 }])
  })

  it('keeps a payment from an account in another currency apart, one sum per currency', () => {
    const totals = debitTotals([
      { amount: 500, currency: 'SEK', fx_total_amount: null },
      { amount: 40, currency: 'EUR' },
      { amount: 60.5, currency: 'eur' },
    ])
    expect(totals).toEqual([
      { currency: 'SEK', amount: 500 },
      { currency: 'EUR', amount: 100.5 },
    ])
  })

  it('has no sum when nothing is planned', () => {
    expect(debitTotals([])).toEqual([])
  })
})
