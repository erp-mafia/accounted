import { describe, expect, it } from 'vitest'
import { clearingAndAccountFromPaymentForm, resolveDomesticBankAccount } from '../domestic-account'

// A made-up Swedbank account: clearing 8327-9 and account 123 456 789-7, both
// halves with a correct modulus-10 check digit.
describe('clearingAndAccountFromPaymentForm', () => {
  it('reads the payment form of a Swedbank account back into its clearing and account', () => {
    const payment = resolveDomesticBankAccount('8327-9', '123 456 789-7')
    expect(payment).toMatchObject({ ok: true, clearing4: '8327', accountDigits: '91234567897' })
    if (!payment.ok) return
    expect(clearingAndAccountFromPaymentForm(payment.clearing4, payment.accountDigits)).toEqual({
      clearing: '83279',
      account: '1234567897',
    })
  })

  it('leaves a pair as given unless both check digits prove the payment form', () => {
    // The account's own check digit is wrong.
    expect(clearingAndAccountFromPaymentForm('8327', '91234567890')).toEqual({ clearing: '8327', account: '91234567890' })
    // The fifth digit is not the clearing's check digit.
    expect(clearingAndAccountFromPaymentForm('8327', '11234567897')).toEqual({ clearing: '8327', account: '11234567897' })
    // Not a Swedbank clearing.
    expect(clearingAndAccountFromPaymentForm('6000', '91234567897')).toEqual({ clearing: '6000', account: '91234567897' })
    // An ordinary pair, normalized.
    expect(clearingAndAccountFromPaymentForm('6000', '123 456 789')).toEqual({ clearing: '6000', account: '123456789' })
  })
})
