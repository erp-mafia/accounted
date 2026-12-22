import { describe, expect, it } from 'vitest'
import { statementClosingBalance } from '../closing-balance'

// The Bokio 1933 statement of 2026-11-23: eight rows on one day, newest first, closing at 0.
const bokio = [
  { date: '2026-11-23', amount: -99, balance: 0 },
  { date: '2026-11-23', amount: -12604, balance: 99 },
  { date: '2026-11-23', amount: -1300, balance: 12703 },
  { date: '2026-11-23', amount: -25.8, balance: 14003 },
  { date: '2026-11-23', amount: -16000.00, balance: 14028.8 },
  { date: '2026-11-23', amount: -763.2, balance: 30028.80 },
  { date: '2026-11-23', amount: -1499, balance: 30792.00 },
  { date: '2026-11-23', amount: -6621, balance: 32291.00 },
  { date: '2026-11-19', amount: -286.25, balance: 39396.55 },
  // The account's first row, years earlier, started from 0 too.
  { date: '2023-01-02', amount: 5000, balance: 5000 },
]

describe('statementClosingBalance', () => {
  it('finds the last row of a day from the balances, newest first', () => {
    expect(statementClosingBalance(bokio)).toEqual({ date: '2026-11-23', balance: 0 })
  })
  it('the same oldest first', () => {
    expect(statementClosingBalance([...bokio].reverse())).toEqual({ date: '2026-11-23', balance: 0 })
  })
  it('null without balances', () => {
    expect(statementClosingBalance([{ date: '2026-11-23', amount: -99 }])).toBeNull()
  })
  it('null when the balances do not say which row is last', () => {
    expect(statementClosingBalance([{ date: '2026-11-23', amount: -1, balance: 5 }, { date: '2026-11-23', amount: -2, balance: 7 }])).toBeNull()
  })
})
