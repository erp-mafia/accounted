import { describe, expect, it } from 'vitest'
import { maskIban, maskPayeeAccount, payeeAccountEnding } from '../account-mask'
import { maskPayeeAccount as reExported } from '../bank-account'

describe('maskIban', () => {
  it('keeps the country, the check digits and the last four', () => {
    // Check digits 00 are never valid: a made-up IBAN.
    expect(maskIban('DE00 1234 5678 9012 3456 78')).toBe('DE00 **** 5678')
    expect(maskIban('DE00123456789012345678')).toBe('DE00 **** 5678')
  })

  it('shows nothing of a value too short to mask', () => {
    expect(maskIban('DE00 12')).toBe('****')
    expect(maskIban('')).toBe('')
  })
})

describe('maskPayeeAccount', () => {
  it('is the one the payment code reads from bank-account.ts', () => {
    expect(reExported).toBe(maskPayeeAccount)
    expect(maskPayeeAccount('6000', '123456789')).toBe('6000-****6789')
  })
})

describe('payeeAccountEnding', () => {
  it('is the part maskPayeeAccount shows, read however the number is written, with nothing starred', () => {
    expect(payeeAccountEnding('6000', '123456789')).toEqual({ clearing: '6000', lastFour: '6789' })
    expect(payeeAccountEnding('8327-9', '12 345 678-9')).toEqual({ clearing: '83279', lastFour: '6789' })
    expect(maskPayeeAccount('8327-9', '12 345 678-9')).toBe('83279-****6789')
  })
})
