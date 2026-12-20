import { describe, expect, it } from 'vitest'
import { makeInvoice } from '@/tests/helpers'
import { buildInvoiceCopyInitial, canCopyInvoice, type InvoiceCopySource } from '@/lib/invoices/copy-invoice'

type CopyItem = InvoiceCopySource['items'][number]

function makeItem(overrides: Partial<CopyItem> = {}): CopyItem {
  return {
    id: 'item-1',
    invoice_id: 'invoice-1',
    sort_order: 0,
    line_type: 'product',
    description: 'Consulting',
    quantity: 2,
    unit: 'tim',
    unit_price: 1000,
    line_total: 2000,
    vat_rate: 25,
    vat_amount: 500,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

describe('canCopyInvoice', () => {
  it.each(['sent', 'paid', 'partially_paid', 'overdue', 'credited'] as const)(
    'allows an issued ordinary invoice with status %s',
    (status) => {
      expect(canCopyInvoice(makeInvoice({ status }))).toBe(true)
    },
  )

  it('rejects drafts, credit notes, other document types, and self-billing invoices', () => {
    expect(canCopyInvoice(makeInvoice({ status: 'draft' }))).toBe(false)
    expect(canCopyInvoice(makeInvoice({ status: 'paid', total: -500 }))).toBe(false)
    expect(canCopyInvoice(makeInvoice({ status: 'sent', credited_invoice_id: 'invoice-original' }))).toBe(false)
    expect(canCopyInvoice(makeInvoice({ status: 'sent', document_type: 'proforma' }))).toBe(false)
    expect(canCopyInvoice(makeInvoice({ status: 'sent', is_self_billed: true }))).toBe(false)
  })

  it('rejects a räntefaktura: a copy would charge the same interest again', () => {
    expect(canCopyInvoice(makeInvoice({ status: 'paid', is_late_interest_invoice: true }))).toBe(false)
  })
})

describe('buildInvoiceCopyInitial', () => {
  it('copies reusable content and clears lifecycle-specific fields', () => {
    const source = makeInvoice({
      id: 'invoice-original',
      invoice_number: 'F-2026007',
      status: 'paid',
      invoice_date: '2026-01-01',
      due_date: '2026-01-31',
      delivery_date: '2025-12-20',
      your_reference: 'Old customer contact',
      our_reference: 'Seller contact',
      notes: 'Reusable terms',
      payment_link_url: 'https://example.com/old-payment',
      journal_entry_id: 'journal-1',
      ore_rounding: true,
      default_dimensions: { '1': 'KS01' },
    })
    const first = makeItem({
      sort_order: 1,
      article_id: 'article-1',
      article: { active: true },
      revenue_account: '3041',
      deduction_type: 'rot',
      labor_hours: 2,
      work_type: 'BYGG',
      housing_designation: 'Old property',
      apartment_number: '1201',
      brf_org_number: '5560000000',
      accrual_period_start: '2026-01-01',
      accrual_period_end: '2026-06-30',
      accrual_balance_account: '2970',
      dimensions: { '6': 'P001' },
    })
    const second = makeItem({ id: 'item-2', sort_order: 0, description: 'First row' })

    const copy = buildInvoiceCopyInitial({ ...source, items: [first, second] })

    expect(copy).toMatchObject({
      source_invoice_number: 'F-2026007',
      customer_id: source.customer_id,
      currency: 'SEK',
      document_type: 'invoice',
      our_reference: 'Seller contact',
      notes: 'Reusable terms',
      default_dimensions: { '1': 'KS01' },
    })
    expect(copy.items.map((item) => item.description)).toEqual(['First row', 'Consulting'])
    expect(copy.items[1]).toMatchObject({
      article_id: 'article-1',
      revenue_account: '3041',
      deduction_type: 'rot',
      labor_hours: 2,
      work_type: 'BYGG',
      housing_designation: null,
      apartment_number: null,
      brf_org_number: null,
      accrual_period_start: null,
      accrual_period_end: null,
      accrual_balance_account: null,
      dimensions: { '6': 'P001' },
    })
    expect(copy).not.toHaveProperty('invoice_date')
    expect(copy).not.toHaveProperty('due_date')
    expect(copy).not.toHaveProperty('your_reference')
    expect(copy).not.toHaveProperty('payment_link_url')
    expect(copy).not.toHaveProperty('journal_entry_id')
    expect(copy).not.toHaveProperty('status')
    expect(copy.domestic_reverse_charge).toBe(false)
  })

  it('links a row to its article only while the article is active, and keeps its text and price either way', () => {
    const row = { article_id: 'article-1', description: 'Support, quarter 4', unit_price: 4500 }
    const copy = buildInvoiceCopyInitial({
      ...makeInvoice({ status: 'paid' }),
      items: [
        makeItem({ ...row, sort_order: 0, article: { active: true } }),
        makeItem({ ...row, sort_order: 1, article: { active: false } }),
        // Not readable by this company, or the row never had one.
        makeItem({ ...row, sort_order: 2, article: null }),
        makeItem({ ...row, sort_order: 3, article_id: null, article: null }),
      ],
    })
    expect(copy.items.map((item) => item.article_id)).toEqual(['article-1', null, null, null])
    for (const item of copy.items) {
      expect(item).toMatchObject({ description: 'Support, quarter 4', unit_price: 4500 })
    }
  })

  it('leaves öresavrundning to the company setting of today, not the source\'s own day', () => {
    // An issued invoice holds the setting it was issued under (frozen when it
    // left draft). A copy is a new invoice: the editor starts it from the
    // company setting, as it does every new invoice.
    for (const oreRounding of [false, true]) {
      const copy = buildInvoiceCopyInitial({
        ...makeInvoice({ status: 'paid', ore_rounding: oreRounding }),
        items: [makeItem()],
      })
      expect(copy).not.toHaveProperty('ore_rounding')
    }
  })

  it('keeps how a row prints: a fixed-price row stays amount only', () => {
    const copy = buildInvoiceCopyInitial({
      ...makeInvoice({ status: 'sent' }),
      items: [
        makeItem({ quantity: 1, unit_price: 30000, line_total: 30000, amount_only: true }),
        makeItem({ id: 'item-2', sort_order: 1 }),
      ],
    })
    expect(copy.items.map((item) => item.amount_only)).toEqual([true, false])
  })

  it('keeps a stated domestic reverse charge for construction services, and only that statement (crm#1007)', () => {
    const items = [makeItem({ vat_rate: 0 })]
    const construction = buildInvoiceCopyInitial({
      ...makeInvoice({ vat_treatment: 'reverse_charge_domestic', vat_treatment_override: 'reverse_charge_domestic' }),
      items,
    })
    expect(construction.domestic_reverse_charge).toBe(true)

    // A goods export stated through the API is not something the editor can
    // show, so the copy starts from the customer's own treatment.
    const goodsExport = buildInvoiceCopyInitial({
      ...makeInvoice({ vat_treatment: 'export', vat_treatment_override: 'export', delivery_country: 'NO' }),
      items,
    })
    expect(goodsExport.domestic_reverse_charge).toBe(false)
  })
})
