import { describe, it, expect } from 'vitest'
import { correctionBalances } from '@/components/bookkeeping/correction-balances'
import { buildCorrectionRows } from '@/components/bookkeeping/correction-preview-rows'
import type { JournalEntryLine } from '@/types'

const line = (account_number: string, debit: number, credit: number) =>
  ({ account_number, debit_amount: debit, credit_amount: credit }) as JournalEntryLine

// A sale credited to 1310 that belongs on 1351.
const rows = buildCorrectionRows(
  [line('1310', 0, 100), line('1940', 80, 0), line('8220', 20, 0)],
  [line('1351', 0, 100), line('1940', 80, 0), line('8220', 20, 0)],
)
const balances = new Map([['1310', -100], ['1351', 300], ['1940', 500], ['8220', 20]])
const scope = { periodStart: '2026-01-01', originalDate: '2026-10-29', originalLocked: false }

describe('correctionBalances', () => {
  it('moves the balance from the wrong account to the right one', () => {
    expect(correctionBalances(rows, balances, scope)).toEqual([
      { account_number: '1310', before: -100, after: 0 },
      { account_number: '1351', before: 300, after: 200 },
      { account_number: '1940', before: 500, after: 500 },
      { account_number: '8220', before: 20, after: 20 },
    ])
  })

  it('shows a debt on its credit side', () => {
    const debt = buildCorrectionRows([line('2893', 0, 50)], [line('2893', 0, 70)])
    expect(correctionBalances(debt, new Map([['2893', -50]]), scope)).toEqual([
      { account_number: '2893', before: 50, after: 70 },
    ])
  })

  it('does not let a storno in an earlier year move a result account', () => {
    const next = { ...scope, periodStart: '2027-01-01' }
    const result = correctionBalances(rows, new Map([['8220', 0], ['1940', 500]]), next)
    expect(result).toEqual([
      { account_number: '1940', before: 500, after: 500 },
      { account_number: '8220', before: 0, after: 20 },
    ])
  })

  it('leaves out an account whose balance could not be read', () => {
    expect(correctionBalances(rows, new Map(), scope)).toEqual([])
  })
})
