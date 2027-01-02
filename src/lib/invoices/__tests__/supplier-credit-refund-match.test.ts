import { describe, expect, it } from 'vitest'
import { suggestSupplierCreditRefunds } from '../supplier-credit-refund-match'
import type { SupplierInvoice } from '@/types'

const credit = (over: Record<string, unknown> = {}) =>
  ({ id: 'c-1', currency: 'SEK', remaining_amount: -2234, supplier_invoice_number: '20635522269', payment_reference: null, supplier: { name: 'Telia Sverige AB' }, ...over }) as unknown as SupplierInvoice
const row = (over: Record<string, unknown> = {}) => ({
  id: 't-1', amount: 2234, currency: 'SEK', journal_entry_id: null, invoice_id: null, supplier_invoice_id: null,
  description: 'Telia återb. 2063 5522 269', original_description: null, merchant_name: null, reference: null, is_ignored: false, ...over,
})
const suggested = (rows: Record<string, unknown>[], credits: SupplierInvoice[]) =>
  [...suggestSupplierCreditRefunds(rows as never, credits)].map(([id, c]) => [id, c.id])

describe('suggestSupplierCreditRefunds', () => {
  it('suggests the credit note the row names, by number or by supplier', () => {
    expect(suggested([row()], [credit()])).toEqual([['t-1', 'c-1']])
    expect(suggested([row({ description: 'TELIA ÅTERBETALNING' })], [credit()])).toEqual([['t-1', 'c-1']])
  })

  it.each([
    ['another amount', { amount: 2000 }],
    ['money out', { amount: -2234 }],
    ['a booked row', { journal_entry_id: 'je' }],
    ['an ignored row', { is_ignored: true }],
    ['a row that names neither', { description: 'Insättning' }],
    ['another currency', { currency: 'EUR' }],
    ['a private row', { is_business: false }],
    ['a row already suggested for a verifikat', { potential_journal_entry_id: 'je' }],
    ['a number that only two fields together spell', { description: 'Insättning 2063', reference: '5522269' }],
  ])('suggests nothing for %s', (_name, over) => {
    expect(suggested([row(over)], [credit()])).toEqual([])
  })

  it('suggests nothing for a credit note already refunded in part', () => {
    expect(suggested([row({ amount: 1234 })], [credit({ paid_amount: -1000, remaining_amount: -1234 })])).toEqual([])
  })

  it('suggests neither of two rows that fit one credit note', () => {
    expect(suggested([row(), row({ id: 't-2' })], [credit()])).toEqual([])
  })

  it('suggests nothing when two credit notes fit', () => {
    expect(suggested([row({ description: 'Telia återbetalning' })], [credit(), credit({ id: 'c-2' })])).toEqual([])
  })
})
