/**
 * A date no räkenskapsår covers is refused with the same way on at every door:
 * create the year, or extend the first one while it is short. The registry
 * repeats the sentences instead of importing them (its browser copy takes no
 * imports), so they are held alike here.
 */
import { describe, expect, it } from 'vitest'
import { getErrorMessage } from '../get-error-message'
import {
  CREATE_FISCAL_YEAR_EN,
  CREATE_FISCAL_YEAR_SV,
  EXTEND_FIRST_FISCAL_YEAR_EN,
  EXTEND_FIRST_FISCAL_YEAR_SV,
} from '../missing-fiscal-year'
import { getErrorEntry } from '../structured-errors'

describe('the refusals of a date no räkenskapsår covers', () => {
  it.each([
    'INVOICE_BOOK_NO_FISCAL_PERIOD',
    'INVOICE_PAID_NO_FISCAL_PERIOD',
    'PEPPOL_FISCAL_PERIOD_MISSING',
    'SI_BOOK_NO_FISCAL_PERIOD',
    'SI_CREATE_NO_FISCAL_PERIOD',
    'BATCH_NO_FISCAL_PERIOD',
    'BULK_BOOK_NO_FISCAL_PERIOD',
    'EXPENSE_CLAIM_NO_FISCAL_PERIOD',
    'EXPENSE_PAYOUT_NO_FISCAL_PERIOD',
    'POS_DAY_NO_FISCAL_PERIOD',
    'SPEND_ITEM_NO_FISCAL_PERIOD',
    'CUSTOMER_LOSS_NO_FISCAL_PERIOD',
    'SETOFF_NO_FISCAL_PERIOD',
  ])('%s says both choices and where, in Swedish and English', (code) => {
    const entry = getErrorEntry(code)!
    expect(entry.message_sv).toContain(CREATE_FISCAL_YEAR_SV)
    expect(entry.message_sv.endsWith(EXTEND_FIRST_FISCAL_YEAR_SV)).toBe(true)
    expect(entry.message_en).toContain(CREATE_FISCAL_YEAR_EN)
    expect(entry.message_en.endsWith(EXTEND_FIRST_FISCAL_YEAR_EN)).toBe(true)
  })

  it('NO_OPEN_PERIOD_FOR_DATE, which a salary run answers, reads the same in the app and over the API', () => {
    const entry = getErrorEntry('NO_OPEN_PERIOD_FOR_DATE')!
    expect(entry.message_sv.endsWith(EXTEND_FIRST_FISCAL_YEAR_SV)).toBe(true)
    expect(entry.message_en.endsWith(EXTEND_FIRST_FISCAL_YEAR_EN)).toBe(true)
    expect(getErrorMessage({ error: { code: 'NO_OPEN_PERIOD_FOR_DATE' } })).toBe(entry.message_sv)
  })
})
