import { describe, expect, it } from 'vitest'
import { pairBookedPayments, paymentWindow, type BookedPaymentRow } from '../booked-payment'
import { makeItem, reading } from './fixtures'

const receipt = (id: string, total: number, date = '2026-11-10', extra: Record<string, unknown> = {}) =>
  makeItem({ id, extracted_data: reading({ documentKind: 'receipt', totals: { total }, invoice: { invoiceDate: date }, ...extra }) })

const row = (id: string, amount: number, date: string, voucher: string | null = 'A12'): BookedPaymentRow => ({
  id,
  date,
  amount,
  currency: 'SEK',
  journal_entry_id: `je-${id}`,
  voucher,
})

describe('paymentWindow', () => {
  it('runs from a few days before the document to well after it, after the due date for an invoice', () => {
    expect(paymentWindow(receipt('r', 120))).toEqual({ total: 120, from: '2026-11-07', to: '2026-12-25' })
    const invoice = makeItem({
      extracted_data: reading({ documentKind: 'supplier_invoice', totals: { total: 900 }, invoice: { invoiceDate: '2026-11-01', dueDate: '2026-11-30' } }),
    })
    expect(paymentWindow(invoice)).toEqual({ total: 900, from: '2026-10-29', to: '2027-01-14' })
  })

  it('has none for a document that cannot have a booked payment', () => {
    expect(paymentWindow(receipt('foreign', 20, '2026-11-10', { invoice: { invoiceDate: '2026-11-10', currency: 'USD' } }))).toBeNull()
    expect(paymentWindow(makeItem({ extracted_data: reading({ documentKind: 'receipt', totals: { total: 120 } }) }))).toBeNull()
    expect(paymentWindow(makeItem({ extracted_data: reading({ documentKind: 'credit_note', totals: { total: -50 }, invoice: { invoiceDate: '2026-11-10' } }) }))).toBeNull()
    // Already answered: matched, booked or registered.
    expect(paymentWindow({ ...receipt('m', 120), matched_transaction_id: 'tx' })).toBeNull()
    expect(paymentWindow({ ...receipt('b', 120), created_journal_entry_id: 'je' })).toBeNull()
  })
})

describe('pairBookedPayments', () => {
  const doc = (id: string, total: number, date = '2026-11-10') => ({ id, window: paymentWindow(receipt(id, total, date))! })

  it('pairs a document with the one booked row that paid exactly its total in its days', () => {
    const paired = pairBookedPayments([doc('kvitto', 459)], [row('tx-1', -459, '2026-11-12', 'A88'), row('tx-2', -460, '2026-11-12')])
    expect(paired.get('kvitto')).toEqual({ transaction_id: 'tx-1', journal_entry_id: 'je-tx-1', voucher: 'A88', date: '2026-11-12', amount: -459, currency: 'SEK' })
  })

  it('pairs nothing outside the days, for money coming in, or when two rows could be it', () => {
    expect(pairBookedPayments([doc('early', 459)], [row('tx', -459, '2026-11-01')]).size).toBe(0)
    expect(pairBookedPayments([doc('late', 459)], [row('tx', -459, '2027-01-30')]).size).toBe(0)
    expect(pairBookedPayments([doc('in', 459)], [row('tx', 459, '2026-11-12')]).size).toBe(0)
    expect(pairBookedPayments([doc('two', 459)], [row('a', -459, '2026-11-11'), row('b', -459, '2026-11-20')]).size).toBe(0)
  })

  it('pairs neither of two documents that point at the same row', () => {
    const paired = pairBookedPayments([doc('one', 459), doc('other', 459, '2026-11-11')], [row('tx', -459, '2026-11-12')])
    expect(paired.size).toBe(0)
  })
})
