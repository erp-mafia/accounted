import { describe, expect, it } from 'vitest'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { nothingToClose, nothingToCloseCode } from '../nothing-to-close'

const LINE = { account_number: '8999', debit_amount: 100, credit_amount: 0 }
const ACCOUNT = { account_number: '3001', account_name: 'Försäljning', amount: 100 }

describe('nothingToClose', () => {
  it('lets a year with a closing verifikat to book through', () => {
    expect(nothingToClose({ closingLines: [LINE], resultAccountSummary: [ACCOUNT] })).toBeNull()
  })

  it('names a year without anything booked on a result account', () => {
    const refusal = nothingToClose({ closingLines: [], resultAccountSummary: [] })

    expect(nothingToCloseCode(refusal)).toBe('YEAR_END_NO_ACTIVITY')
    expect(getErrorMessage(refusal)).toMatch(/^Räkenskapsperioden saknar bokförd aktivitet/)
    expect(getErrorMessage(refusal, { locale: 'en' })).toMatch(/^The fiscal period has no posted activity/)
  })

  it('names both ways out when the result is in equity already', () => {
    const refusal = nothingToClose({ closingLines: [], resultAccountSummary: [ACCOUNT] })

    expect(nothingToCloseCode(refusal)).toBe('YEAR_END_RESULT_ZERO')
    expect(getErrorMessage(refusal)).toMatch(/tidigare program: klarmarkera året.*mot 8999 för hand här: återför/)
    const structured = getStructuredError(refusal)
    expect(structured.message_en).toMatch(/earlier program, mark the year as closed.*reverse \(storno\) that voucher/)
    expect(structured.remediation?.description).toMatch(/gnubok_close_fiscal_period_external.*gnubok_reverse_journal_entry/)
    expect(structured.retryable).toBe(false)
  })
})

describe('nothingToCloseCode', () => {
  it.each([[null], [undefined], [new Error('Result is zero')], [Object.assign(new Error('x'), { code: 'YEAR_END_FAILED' })]])(
    'is null for another failure: %s',
    (err) => {
      expect(nothingToCloseCode(err)).toBeNull()
    },
  )
})
