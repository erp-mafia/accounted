import { describe, it, expect } from 'vitest'
import { closingStatementBalance } from '../statement-balance'

describe('closingStatementBalance', () => {
  it('takes the last row of the newest day whatever order the rows come in', () => {
    // 2026-12-01: 12 000 -5 000 -150 = 6 850 (a file lists them in either order).
    const rows = [
      { date: '2026-11-23', amount: 12000, balance_after: 12000 },
      { date: '2026-12-01', amount: -150, balance_after: 11850 },
      { date: '2026-12-01', amount: -5000, balance_after: 6850 },
    ]
    expect(closingStatementBalance(rows)).toEqual({ balance: 6850, date: '2026-12-01' })
    expect(closingStatementBalance([...rows].reverse())).toEqual({ balance: 6850, date: '2026-12-01' })
  })

  it('accepts numeric strings from the database', () => {
    expect(closingStatementBalance([{ date: '2026-12-01', amount: '-150.00', balance_after: '6850.25' }])).toEqual({ balance: 6850.25, date: '2026-12-01' })
  })

  it('gives up when the day does not close on one row or carries no saldo', () => {
    expect(closingStatementBalance([
      { date: '2026-12-01', amount: -1, balance_after: 10 },
      { date: '2026-12-01', amount: -1, balance_after: 20 },
    ])).toBeNull()
    expect(closingStatementBalance([{ date: '2026-12-01', amount: -1, balance_after: null }])).toBeNull()
    expect(closingStatementBalance([])).toBeNull()
  })
})
