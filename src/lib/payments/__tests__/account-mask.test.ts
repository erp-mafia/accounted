import { describe, expect, it } from 'vitest'
import { maskIban, maskPayeeAccount } from '../account-mask'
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
