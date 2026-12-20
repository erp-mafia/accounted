import { describe, expect, it } from 'vitest'
import { getStructuredError } from '../get-structured-error'

describe('a send with no clear answer from the mail provider', () => {
  it.each(['INVOICE_PAYMENT_CONFIRMATION_UNCONFIRMED', 'INVOICE_SEND_UNCONFIRMED'])(
    '%s is not retryable, although it answers 502: the mail may have gone out',
    (code) => {
      const s = getStructuredError(Object.assign(new Error('lost reply'), { code }))
      expect(s.code).toBe(code)
      expect(s.retryable).toBe(false)
    },
  )
})
