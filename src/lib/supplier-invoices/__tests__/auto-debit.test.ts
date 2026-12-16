/**
 * autoDebitBlock: the one rule for where "dras automatiskt" may be turned on,
 * asked by the detail page's checkbox and by the shared header update.
 */
import { describe, expect, it } from 'vitest'
import { autoDebitBlock, autoDebitRefusedByDatabase } from '../auto-debit'

const INVOICE = { is_credit_note: false, total: 500, credited_invoice_id: null }
const ORDER = {
  id: 'po-1',
  status: 'accepted',
  created_at: '2026-06-01T09:00:00Z',
  requested_execution_date: '2026-06-30',
  provider_status: null,
  provider_error_code: null,
}
const FILE = { id: 'batch-1', created_at: '2026-06-01T09:00:00Z' }

describe('autoDebitBlock', () => {
  it('allows an invoice that nothing pays, also while its payments are not read yet', () => {
    expect(autoDebitBlock(INVOICE, { batch: null, payment_order: null })).toBeNull()
    expect(autoDebitBlock(INVOICE, null)).toBeNull()
    expect(autoDebitBlock(INVOICE, undefined)).toBeNull()
  })

  it('blocks a credit note, by its flag, its original or its sign', () => {
    expect(autoDebitBlock({ ...INVOICE, is_credit_note: true }, null)).toBe('credit_note')
    expect(autoDebitBlock({ ...INVOICE, credited_invoice_id: 'si-0' }, null)).toBe('credit_note')
    expect(autoDebitBlock({ ...INVOICE, total: -500 }, null)).toBe('credit_note')
  })

  it('blocks an invoice a bank payment or a payment file carries, the bank payment first', () => {
    expect(autoDebitBlock(INVOICE, { batch: null, payment_order: ORDER })).toBe('bank_payment')
    expect(autoDebitBlock(INVOICE, { batch: FILE, payment_order: null })).toBe('payment_file')
    expect(autoDebitBlock(INVOICE, { batch: FILE, payment_order: ORDER })).toBe('bank_payment')
  })
})

describe('autoDebitRefusedByDatabase', () => {
  const refusal = (details: string | null) => ({ code: '23514', message: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY', details })

  it('reads what carries the invoice from the refusal\'s detail', () => {
    expect(autoDebitRefusedByDatabase(refusal(JSON.stringify({ reason: 'bank_payment', payment_order_id: 'po-1', supplier_invoice_id: 'si-1' })))).toEqual({
      reason: 'bank_payment',
      payment_order_id: 'po-1',
      supplier_invoice_id: 'si-1',
    })
    expect(autoDebitRefusedByDatabase(refusal(JSON.stringify({ reason: 'payment_file', batch_id: 'b-1' })))).toEqual({
      reason: 'payment_file',
      batch_id: 'b-1',
    })
  })

  it('is still the refusal when the detail cannot be read', () => {
    expect(autoDebitRefusedByDatabase(refusal(null))).toEqual({ reason: 'race' })
    expect(autoDebitRefusedByDatabase(refusal('not json'))).toEqual({ reason: 'race' })
    expect(autoDebitRefusedByDatabase(refusal(JSON.stringify({ reason: 'other' })))).toEqual({ reason: 'race' })
  })

  it('is null for every other error', () => {
    expect(autoDebitRefusedByDatabase(null)).toBeNull()
    expect(autoDebitRefusedByDatabase({ code: '23514', message: 'violates check constraint', details: null })).toBeNull()
    expect(autoDebitRefusedByDatabase({ code: 'P0001', message: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY', details: null })).toBeNull()
  })
})
