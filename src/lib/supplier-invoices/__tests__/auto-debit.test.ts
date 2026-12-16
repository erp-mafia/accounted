/**
 * autoDebitBlock: the one rule for where "dras automatiskt" may be turned on,
 * asked by the detail page's checkbox and by the shared header update.
 */
import { describe, expect, it } from 'vitest'
import { autoDebitBlock } from '../auto-debit'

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
