import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { documentsNotCounted, documentsOfPeriod } from '../documents'
import { purchaseInvoicesByEntry } from '../purchases'
import { saleDocument, saleInvoicesByEntry, type SaleInvoice } from '../sales'

const COMPANY = 'company-1'
const REGISTRATION = 'registration-1'
const Q3 = { start: '2026-07-01', end: '2026-09-30' }

type Row = Record<string, unknown>
const invoice = (id: string, over: Row = {}): Row => ({
  id, company_id: COMPANY, vat_registration_id: REGISTRATION, document_type: 'invoice', status: 'sent',
  invoice_number: id, invoice_date: '2026-08-10', subtotal: 100, vat_amount: 21, journal_entry_id: null, ...over,
})
const supplierInvoice = (id: string, item: Row, over: Row = {}): Row => ({
  id, company_id: COMPANY, vat_registration_id: REGISTRATION, status: 'approved', supplier_invoice_number: id, invoice_date: '2026-08-11',
  delivery_date: null, registration_purchase: 'local_vat', registration_journal_entry_id: null, payment_journal_entry_id: null,
  items: [{ line_total: 100, vat_amount: 21, reverse_charge_rate: null, ...item }], ...over,
})
const entry = (id: string, over: Row = {}): Row => ({
  id, company_id: COMPANY, entry_date: '2026-08-10', status: 'posted', source_type: 'manual', source_id: null, correction_of_id: null, ...over,
})

async function missing(tables: { invoices?: Row[]; supplier_invoices?: Row[]; supplier_invoice_items?: Row[]; journal_entries?: Row[] }, counted: string[] = []) {
  const { supabase } = createRowsMockSupabase({ invoices: [], supplier_invoices: [], journal_entries: [], ...tables })
  const client = supabase as unknown as SupabaseClient
  const documents = await documentsOfPeriod(client, COMPANY, REGISTRATION, Q3)
  const found = await documentsNotCounted(client, COMPANY, documents, new Set(counted), Q3)
  // Only the lists with something in them.
  const lists = (['unbooked', 'elsewhere', 'otherPeriod'] as const).filter((where) => found[where].length > 0)
  return Object.fromEntries(lists.map((where) => [where, found[where].map(({ number }) => number)]))
}

describe('the invoices of a period that its figures do not hold', () => {
  it('are those that belong to the period under the registration, with something to declare', async () => {
    const found = await missing({
      invoices: [
        invoice('sent'),
        invoice('first-day', { invoice_date: Q3.start }),
        invoice('last-day', { invoice_date: Q3.end }),
        invoice('before', { invoice_date: '2026-06-30' }),
        invoice('after', { invoice_date: '2026-10-01' }),
        invoice('quote', { document_type: 'quote' }),
        invoice('without-vat', { vat_amount: 0 }),
        // 100 at one rate and 100 off at another: no net, and VAT.
        invoice('rows-that-cancel', { subtotal: 0, vat_amount: 12 }),
        invoice('nothing', { subtotal: 0, vat_amount: 0 }),
        invoice('swedish', { vat_registration_id: null }),
        invoice('other-company', { company_id: 'company-2' }),
      ],
      supplier_invoices: [
        supplierInvoice('with-vat', {}),
        supplierInvoice('bought-without-vat', { vat_amount: 0 }),
        supplierInvoice('assessed', { vat_amount: 0, reverse_charge_rate: 0.21 }, { registration_purchase: 'eu_acquisition' }),
        supplierInvoice('exempt', { vat_amount: 0, reverse_charge_rate: 0 }, { registration_purchase: 'eu_acquisition' }),
        supplierInvoice('reversed', {}, { status: 'reversed' }),
      ],
    })
    expect(found).toEqual({ unbooked: ['first-day', 'last-day', 'rows-that-cancel', 'sent', 'without-vat', 'assessed', 'with-vat'] })
  })

  it('hold goods from another EU country in the period their VAT falls due in, invoiced later or not', async () => {
    const acquired = (id: string, delivery_date: string | null, invoice_date: string, over: Row = {}) =>
      supplierInvoice(id, { vat_amount: 0, reverse_charge_rate: 0.21 }, { registration_purchase: 'eu_acquisition', delivery_date, invoice_date, ...over })
    expect(await missing({
      supplier_invoices: [
        // The 15th of the month after the delivery, or the invoice when that is first.
        acquired('delivered in June', '2026-06-01', '2026-11-02'),
        acquired('delivered in August', '2026-08-31', '2026-10-20'),
        acquired('invoiced at once', '2026-09-30', '2026-09-30'),
        acquired('due in October', '2026-09-01', '2026-10-20'),
        acquired('due in June', '2026-05-31', '2026-07-01'),
        acquired('no delivery stated', null, '2026-07-01'),
        // Goods bought in the country with its VAT go by their invoice.
        supplierInvoice('bought there', {}, { delivery_date: '2026-08-01', invoice_date: '2026-10-01' }),
        supplierInvoice('bought there before', {}, { delivery_date: '2026-05-01', invoice_date: '2026-07-01' }),
      ],
    })).toEqual({ unbooked: ['bought there before', 'invoiced at once', 'no delivery stated', 'delivered in August', 'delivered in June'] })
  })

  it('say what they are, for the page to link to', async () => {
    const { supabase } = createRowsMockSupabase({
      invoices: [invoice('i', { invoice_number: '1007' })], supplier_invoices: [supplierInvoice('s', {}, { supplier_invoice_number: null })], journal_entries: [],
    })
    const client = supabase as unknown as SupabaseClient
    const { unbooked } = await documentsNotCounted(client, COMPANY, await documentsOfPeriod(client, COMPANY, REGISTRATION, Q3), new Set(), Q3)
    expect(unbooked).toEqual([
      { invoice_id: 'i', supplier_invoice_id: null, number: '1007', date: '2026-08-10' },
      { invoice_id: null, supplier_invoice_id: 's', number: null, date: '2026-08-11' },
    ])
  })

  it('leave out what the figures hold', async () => {
    expect(await missing({ invoices: [invoice('a'), invoice('b')] }, ['a'])).toEqual({ unbooked: ['b'] })
  })

  it('are booked elsewhere when a verifikat of the period stands for them, or in the period of the one that does', async () => {
    expect(await missing({
      invoices: [
        invoice('linked', { journal_entry_id: 'e-linked' }),
        invoice('paid-when-issued'),
        invoice('linked-too', { journal_entry_id: 'e-linked' }),
        invoice('next-quarter', { journal_entry_id: 'e-next' }),
        invoice('only-paid'),
      ],
      supplier_invoices: [
        supplierInvoice('registered', {}, { registration_journal_entry_id: 'e-registered' }),
        supplierInvoice('booked-when-paid', {}, { payment_journal_entry_id: 'e-paid' }),
      ],
      journal_entries: [
        entry('e-linked'),
        entry('e-cash', { source_type: 'invoice_cash_payment', source_id: 'paid-when-issued' }),
        entry('e-next', { entry_date: '2026-10-01' }),
        // A payment has the invoice as its source and books no sale.
        entry('e-payment', { source_type: 'invoice_paid', source_id: 'only-paid' }),
        entry('e-registered'),
        entry('e-paid'),
      ],
    })).toEqual({
      unbooked: ['only-paid'],
      elsewhere: ['linked', 'linked-too', 'paid-when-issued', 'booked-when-paid', 'registered'],
      otherPeriod: ['next-quarter'],
    })
  })

  it('are followed from a verifikat that was corrected to the one that stands', async () => {
    // A storno keeps the invoice as its source.
    const booked = (id: string, source_id: string) => [
      entry(id, { status: 'reversed', source_type: 'invoice_created', source_id }), entry(`${id}-storno`, { source_type: 'storno', source_id }),
    ]
    expect(await missing({
      invoices: [invoice('corrected', { journal_entry_id: 'c1' }), invoice('undone', { journal_entry_id: 'u1' })],
      journal_entries: [
        ...booked('c1', 'corrected'),
        entry('c2', { status: 'reversed', source_type: 'correction', correction_of_id: 'c1' }),
        entry('c3', { source_type: 'correction', correction_of_id: 'c2' }),
        ...booked('u1', 'undone'),
      ],
    })).toEqual({ unbooked: ['undone'], elsewhere: ['corrected'] })
  })
})

describe('an invoice of more rows than one answer holds', () => {
  // PostgREST gives the first 1 000 rows inside their invoice, and says nothing of the last one.
  const rows = (invoiceColumn: string, last: Row): Row[] => Array.from({ length: 1_001 }, (_, i) => ({
    id: `r${String(i).padStart(4, '0')}`, [invoiceColumn]: 'long', account_number: '4010', line_total: 1, vat_rate: 0, vat_amount: 0, reverse_charge_rate: null, reverse_charge_deduction_share: null,
    ...(i === 1_000 ? last : {}),
  }))
  const bought = rows('supplier_invoice_id', { account_number: '1220', vat_rate: 0.21, vat_amount: 0.21 })
  const long = supplierInvoice('long', {}, { items: bought.slice(0, 1_000), registration_journal_entry_id: 'e' })
  const booked = { id: 'e', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null }

  it('is read to the last one, which can be the one with VAT', async () => {
    expect(await missing({ supplier_invoices: [{ ...long, registration_journal_entry_id: null }], supplier_invoice_items: bought })).toEqual({ unbooked: ['long'] })
  })

  it('gives a purchase every row, and a sale the number of them', async () => {
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [long], supplier_invoice_items: bought,
      invoices: [invoice('long', { journal_entry_id: 'e', items: rows('invoice_id', {}).slice(0, 1_000) })], invoice_items: rows('invoice_id', {}),
      journal_entries: [entry('e')],
    })
    const client = supabase as unknown as SupabaseClient
    const purchases = await purchaseInvoicesByEntry(client, COMPANY, REGISTRATION, [booked as never])
    expect(purchases.get('e')![0]!.items).toHaveLength(1_001)
    expect(purchases.get('e')![0]!.items.at(-1)).toMatchObject({ account_number: '1220', vat_amount: 0.21 })
    expect(saleDocument((await saleInvoicesByEntry(client, COMPANY, [booked as never])).get('e')!)).toMatchObject({ rows: 1_001 })
  })
})

describe('what the invoices behind a verifikat say of its amounts', () => {
  const sold = (over: Partial<SaleInvoice> = {}): SaleInvoice => ({
    id: 'i', customer_id: null, currency: 'EUR', exchange_rate: '11.4523', invoice_date: '2026-08-10', credited_invoice_id: null, items: [{ id: 'r1' }, { id: 'r2' }], ...over,
  })

  it('is their currency, their rate and how many rows they have', () => {
    expect(saleDocument([])).toBeNull()
    expect(saleDocument([sold()])).toEqual({ currency: 'EUR', exchange_rate: 11.4523, rows: 2 })
    expect(saleDocument([sold(), sold({ id: 'j' })])).toEqual({ currency: 'EUR', exchange_rate: 11.4523, rows: 4 })
  })

  it('is no rate for kronor, for a rate that is missing, or for two that differ', () => {
    expect(saleDocument([sold({ currency: 'SEK', exchange_rate: 1 })])).toMatchObject({ currency: 'SEK', exchange_rate: null })
    expect(saleDocument([sold({ currency: null, exchange_rate: null })])).toMatchObject({ currency: 'SEK', exchange_rate: null })
    expect(saleDocument([sold({ exchange_rate: null })])).toMatchObject({ exchange_rate: null })
    expect(saleDocument([sold(), sold({ exchange_rate: 11.5 })])).toMatchObject({ exchange_rate: null, rows: 4 })
    expect(saleDocument([sold(), sold({ currency: 'USD' })])).toMatchObject({ exchange_rate: null })
  })
})
