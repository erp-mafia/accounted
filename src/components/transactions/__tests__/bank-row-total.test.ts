import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bankRowInitialLines, bankRowTotal } from '../bank-row-lines'

/**
 * "Använd mall" asked for the total on a bank row whose amount the form
 * already showed. The total is the row's own, as Bokför direkt prefills it.
 */
const row = (over: Partial<Parameters<typeof bankRowTotal>[0]>): Parameters<typeof bankRowTotal>[0] => ({
  amount: -5064,
  amount_sek: null,
  currency: 'SEK',
  exchange_rate: null,
  ...over,
})

describe('bankRowTotal', () => {
  it('is what the row moved, whichever way', () => {
    expect(bankRowTotal(row({}))).toBe(5064)
    expect(bankRowTotal(row({ amount: 130792.44 }))).toBe(130792.44)
  })

  it('is the same kronor the bank line opens with on a foreign row', () => {
    const foreign = row({ amount: -100, currency: 'EUR', amount_sek: -1123.45, exchange_rate: 11.2345 })
    expect(bankRowTotal(foreign)).toBe(1123.45)
    expect(Number(bankRowInitialLines(foreign, 'Bank', '1930')[0].credit_amount)).toBe(1123.45)
  })

  it('is left to the person on a foreign row without a rate', () => {
    expect(bankRowTotal(row({ amount: -100, currency: 'EUR' }))).toBeUndefined()
  })
})

describe('the forms that book a bank row hand the total to "Använd mall"', () => {
  const source = (...path: string[]) => readFileSync(join(__dirname, '..', '..', ...path), 'utf8')

  it.each([
    ['bookkeeping', 'BookingScreen.tsx'],
    ['transactions', 'TransactionBookingDialog.tsx'],
  ])('%s/%s', (...path) => {
    expect(source(...path)).toContain('templateTotal={bankRowTotal(transaction)}')
  })

  it('JournalEntryForm passes it on', () => {
    expect(source('bookkeeping', 'JournalEntryForm.tsx')).toContain('defaultAmount={templateTotal}')
  })
})
