/**
 * The match dialogs' half of BANK_ROW_NAMES_OTHER_PAYMENT: the refusal is a
 * question, and the answer reaches the request beside the other choices.
 */
import { describe, expect, it } from 'vitest'
import { invoiceMatchBody } from '../invoice-match-body'
import { readOtherPayment } from '../other-payment'

const refusal = { error: { code: 'BANK_ROW_NAMES_OTHER_PAYMENT', details: { payment_order_id: 'order-1' } } }

describe('readOtherPayment', () => {
  it('reads the payment and the sentence from the refusal, and nothing from another answer', () => {
    expect(readOtherPayment(refusal, () => 'Enligt banken')).toEqual({ paymentOrderId: 'order-1', message: 'Enligt banken' })
    expect(readOtherPayment({ error: { code: 'MATCH_SI_POSSIBLE_DUPLICATE', details: {} } }, () => 'x')).toBeNull()
    expect(readOtherPayment({ error: { code: 'BANK_ROW_NAMES_OTHER_PAYMENT' } }, () => 'x')).toBeNull()
    expect(readOtherPayment(null, () => 'x')).toBeNull()
  })
})

describe('invoiceMatchBody', () => {
  it('sends the answer on a supplier match beside the choice it was refused for, never on a customer match', () => {
    const opts = { force: true, expected_journal_entry_id: 'je-1', storno_existing: true, expected_payment_order_id: 'order-1' }
    expect(invoiceMatchBody('supplier', 'si-1', opts)).toEqual({ supplier_invoice_id: 'si-1', ...opts })
    expect(invoiceMatchBody('customer', 'ci-1', opts)).not.toHaveProperty('expected_payment_order_id')
  })
})
