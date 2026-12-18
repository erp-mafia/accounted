import { describe, expect, it } from 'vitest'
import { getStructuredError } from '../get-structured-error'

describe('a send with no clear answer from the mail provider', () => {
  it('is not retryable, although it answers 502: the mail may have gone out', () => {
    const s = getStructuredError(Object.assign(new Error('lost reply'), { code: 'INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED' }))
    expect(s.code).toBe('INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED')
    expect(s.retryable).toBe(false)
  })
})
