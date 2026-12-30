import { describe, expect, it } from 'vitest'
import { taxPaymentWay } from '../tax-payment-way'

const due = { open: true, paidByBank: false, bankAvailable: true, waiting: false }

describe('taxPaymentWay: the one way to pay the panel leads with', () => {
  it('signs the payment that waits instead of making another', () => {
    expect(taxPaymentWay({ ...due, waiting: true })).toBe('sign')
  })

  it('pays through the bank where the company can, else by the payment file', () => {
    expect(taxPaymentWay(due)).toBe('bank')
    expect(taxPaymentWay({ ...due, bankAvailable: false })).toBe('file')
    // A payment left from before bank payments were switched off cannot be signed.
    expect(taxPaymentWay({ ...due, bankAvailable: false, waiting: true })).toBe('file')
  })

  it('leads with nothing until it is known, and once there is nothing to pay', () => {
    expect(taxPaymentWay({ ...due, bankAvailable: null })).toBeNull()
    expect(taxPaymentWay({ ...due, open: false })).toBeNull()
    expect(taxPaymentWay({ ...due, paidByBank: true, waiting: true })).toBeNull()
  })
})
