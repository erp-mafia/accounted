import { describe, expect, it } from 'vitest'
import type { LedgerEntry } from '../ledger'
import { statementRows } from '../statement'

function entry(id: string, entryDate: string, debit: number, credit: number, extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    id,
    voucher: id,
    entryDate,
    status: 'posted',
    reversesId: null,
    description: id,
    registeredOn: entryDate,
    fiscalPeriodId: 'p',
    lines: [{ account: '2821', debit, credit }],
    ...extra,
  }
}

describe('statementRows', () => {
  it('runs the debt from the opening saldo, credit up and debit down, in date and voucher order', () => {
    const rows = statementRows([entry('A10', '2026-12-23', 0, 25000), entry('A9', '2026-12-01', 10000, 0)], '2821', 15000, '2026-01-01')
    expect(rows.map((r) => [r.voucher, r.balance])).toEqual([['A9', 5000], ['A10', 30000]])
  })

  it('leaves out reversed pairs, the ingående balans verifikat and what was booked before the span', () => {
    const rows = statementRows(
      [
        entry('A1', '2025-12-01', 0, 100),
        entry('IB', '2026-01-01', 0, 100, { sourceType: 'opening_balance' }),
        entry('A2', '2026-02-01', 0, 500, { status: 'reversed' }),
        entry('A3', '2026-02-02', 500, 0, { reversesId: 'A2' }),
        entry('A4', '2026-03-01', 40, 0),
      ],
      '2821',
      100,
      '2026-01-01',
    )
    expect(rows.map((r) => [r.voucher, r.balance])).toEqual([['A4', 60]])
  })
})
