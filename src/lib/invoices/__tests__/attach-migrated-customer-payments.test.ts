/**
 * A migrated customer invoice that arrived paid is tied to the imported
 * verifikat that booked its payment: the one that ends with the invoice's
 * number, puts its total on the bank and is dated its payment day. The books
 * are rows here, so every read and the payment row are the code's own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createRowsMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/core/documents/customer-invoice-underlag', () => ({ anchorCustomerInvoiceDocument: vi.fn() }))

import { anchorCustomerInvoiceDocument } from '@/lib/core/documents/customer-invoice-underlag'
import { fetchPaymentsAsOf, resolveOutstandingAsOf } from '@/lib/reports/reskontra-payments'
import { attachMigratedCustomerPayments, citedCustomerInvoiceNumber } from '../attach-migrated-customer-payments'

const COMPANY = 'company-1'
const anchor = vi.mocked(anchorCustomerInvoiceDocument)

type Row = Record<string, unknown>
type Write = { table: string; method: string; row: unknown }

const invoice = (over: Row = {}): Row => ({
  id: 'inv-1', company_id: COMPANY, status: 'paid', document_type: 'invoice', currency: 'SEK', credited_invoice_id: null,
  invoice_number: '1042', total: 1250, paid_amount: 1250, invoice_date: '2025-03-01', paid_at: '2025-03-28T00:00:00+00:00',
  journal_entry_id: null, deduction_total: null, ...over,
})
const entry = (id: string, description: string, over: Row = {}): Row => ({
  id, description, company_id: COMPANY, mailed_file: false, status: 'posted', entry_date: '2025-03-28', ...over,
})
let seq = 0
const line = (entryId: string, account: string, debit: number, credit = 0): Row => ({
  id: `line-${++seq}`, journal_entry_id: entryId, account_number: account, debit_amount: debit, credit_amount: credit,
})
const payment = entry('je-pay', 'Inbetalning från Kunden AB, 1042')
/** Another verifikat later in the old books, so that they reach past the payment. */
const later = entry('je-late', 'Lön', { entry_date: '2025-12-31' })
const cashSale = (entryId = 'je-pay') => [line(entryId, '1930', 1250), line(entryId, '3041', 0, 1000), line(entryId, '2611', 0, 250)]

const books = (tables: Record<string, Row[]> = {}, options: Parameters<typeof createRowsMockSupabase>[2] = {}) => {
  const writes: Write[] = []
  const { supabase } = createRowsMockSupabase({
    invoices: [invoice()],
    invoice_payments: [],
    imported_entries: [payment],
    journal_entry_lines: cashSale(),
    company_settings: [{ company_id: COMPANY, accounting_method: 'cash' }],
    fiscal_periods: [{ company_id: COMPANY, period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null }],
    document_attachments: [],
    ...tables,
  }, writes, options)
  return { supabase, writes }
}

const run = (supabase: unknown, options: { invoiceIds?: string[]; dryRun?: boolean } = {}) =>
  attachMigratedCustomerPayments({ supabase: supabase as never, companyId: COMPANY, userId: 'user-1', ...options })

/** Judged, and left alone: nothing written. */
async function expectLeft(tables: Record<string, Row[]>) {
  const { supabase, writes } = books(tables)
  expect(await run(supabase)).toMatchObject({ scanned: 1, attached: 0, unmatched: 1, failed: 0, links: [] })
  expect(writes).toEqual([])
}

describe('citedCustomerInvoiceNumber', () => {
  it.each([
    ['Inbetalning från Kunden AB, 1042', '1042'],
    ['Kundfaktura till Bygg, Måleri & Co, 77', '77'],
    ['Inbetalning från Kunden AB 1042', null],
    ['Inbetalning från Kunden AB, 1042 (rättad)', null],
    ['Levbet Leverantör AB (487)', null],
    ['Hyra, kvartal 1', null],
    [null, null],
  ])('reads %s as %s', (text, number) => {
    expect(citedCustomerInvoiceNumber(text)).toBe(number)
  })
})

describe('attachMigratedCustomerPayments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    anchor.mockResolvedValue(null)
  })

  it('writes one payment row, and nothing on the invoice or the books', async () => {
    const { supabase, writes } = books()
    const result = await run(supabase)

    expect(result).toMatchObject({ scanned: 1, attached: 1, unmatched: 0, failed: 0,
      links: [{ invoice_id: 'inv-1', journal_entry_id: 'je-pay', entry_date: '2025-03-28', amount: 1250 }] })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ table: 'invoice_payments', method: 'insert', row: {
      user_id: 'user-1', company_id: COMPANY, invoice_id: 'inv-1', journal_entry_id: 'je-pay', transaction_id: null,
      payment_date: '2025-03-28', amount: 1250, currency: 'SEK', source: 'import', link_basis: 'import_carried_over',
      link_evidence: expect.objectContaining({ reference: '1042' }),
    } })
  })

  it('judges the pair by the same rules in a dry run, and writes nothing', async () => {
    const { supabase, writes } = books()
    expect(await run(supabase, { dryRun: true })).toMatchObject({ attached: 1, unmatched: 0, documents: 0 })
    expect(writes).toEqual([])
    expect(anchor).not.toHaveBeenCalled()
  })

  it('reads an invoice once: a second run finds the row and leaves it', async () => {
    const { supabase, writes } = books()
    await run(supabase)
    expect(await run(supabase)).toMatchObject({ scanned: 0, attached: 0, unmatched: 0 })
    expect(writes).toHaveLength(1)
  })

  it.each(['2025-02-28', '2025-03-27', '2025-03-28', '2025-12-31'])(
    'leaves what was open on %s as it was',
    async (asOf) => {
      const { supabase } = books()
      const openOn = async () => resolveOutstandingAsOf(
        invoice() as { id: string; paid_at: string }, 1250, 0,
        await fetchPaymentsAsOf(supabase as never, 'invoice_payments', 'invoice_id', COMPANY, asOf), asOf).outstanding
      const before = await openOn()
      expect((await run(supabase)).attached).toBe(1)
      expect(await openOn()).toBe(before)
    },
  )

  it('ties only the invoices it is given', async () => {
    const { supabase } = books()
    expect(await run(supabase, { invoiceIds: ['inv-2'] })).toMatchObject({ scanned: 0, attached: 0 })
    expect(await run(supabase, { invoiceIds: ['inv-1'] })).toMatchObject({ scanned: 1, attached: 1 })
  })

  it('reads nothing more for a company without a previous system', async () => {
    const { supabase } = books({ imported_entries: [] })
    expect(await run(supabase)).toMatchObject({ scanned: 0 })
    expect(supabase.from).not.toHaveBeenCalledWith('invoices')
  })

  it('leaves a payment the old system took back', () => expectLeft({
    imported_entries: [payment, entry('je-back', 'Korrigering av inbetalning från Kunden AB, 1042')],
    journal_entry_lines: [...cashSale(), line('je-back', '1930', 0, 1250), line('je-back', '3041', 1000), line('je-back', '2611', 250)],
  }))

  it('leaves an invoice paid in two parts', () => expectLeft({
    imported_entries: [entry('je-a', 'Delinbetalning från Kunden AB, 1042', { entry_date: '2025-03-10' }), payment],
    journal_entry_lines: [line('je-a', '1930', 500), line('je-a', '3041', 0, 500), line('je-pay', '1930', 750), line('je-pay', '3041', 0, 750)],
  }))

  it.each([
    ['another amount on the bank', { journal_entry_lines: [line('je-pay', '1930', 1249), line('je-pay', '3740', 1), line('je-pay', '3041', 0, 1250)] }],
    ['another day than the source says it was paid', { imported_entries: [entry('je-pay', 'Inbetalning från Kunden AB, 1042', { entry_date: '2025-03-27' })] }],
    ['a payment before the invoice', { invoices: [invoice({ invoice_date: '2025-03-29' })], imported_entries: [payment, later] }],
    ['a text that only holds the number', { imported_entries: [entry('je-pay', 'Inbetalning från Kunden AB, order 1042')] }],
    ['a verifikat that books no sale', { journal_entry_lines: [line('je-pay', '1930', 1250), line('je-pay', '2018', 0, 1250)] }],
    ['a reversed verifikat', { imported_entries: [entry('je-pay', 'Inbetalning från Kunden AB, 1042', { status: 'reversed' }), later] }],
    ['a verifikat from a mailed file', { imported_entries: [entry('je-pay', 'Inbetalning från Kunden AB, 1042', { mailed_file: true }), later] }],
    ['a verifikat that already pays another invoice', { invoice_payments: [{ id: 'p-1', company_id: COMPANY, invoice_id: 'inv-9', journal_entry_id: 'je-pay' }] }],
    ['a verifikat that books another invoice', { invoices: [invoice(), invoice({ id: 'inv-9', invoice_number: 'A-9', journal_entry_id: 'je-pay' })] }],
  ])('leaves %s', (_what, tables) => expectLeft(tables as Record<string, Row[]>))

  it.each([
    ['open', { status: 'sent' }],
    ['in another currency', { currency: 'EUR' }],
    ['without a payment day', { paid_at: null }],
    ['with a ROT/RUT share', { deduction_total: 300 }],
    ['paid in part', { paid_amount: 1000 }],
    ['a credit note', { credited_invoice_id: 'inv-0' }],
    ['numbered with letters', { invoice_number: 'F%42' }],
  ])('does not read an invoice that is %s', async (_what, over) => {
    const { supabase, writes } = books({ invoices: [invoice(over)] })
    expect(await run(supabase)).toMatchObject({ scanned: 0, attached: 0 })
    expect(writes).toEqual([])
  })

  it('is not confused by a supplier payment that ends with the same number', async () => {
    const { supabase } = books({
      imported_entries: [payment, entry('je-sup', 'Betalning till Leverantören AB, 1042')],
      journal_entry_lines: [...cashSale(), line('je-sup', '1930', 0, 400), line('je-sup', '2440', 400.4), line('je-sup', '3740', 0, 0.4)],
    })
    expect(await run(supabase)).toMatchObject({ attached: 1, links: [{ journal_entry_id: 'je-pay' }] })
  })

  describe('an invoice whose sale is booked on its own verifikat', () => {
    const booked = { invoices: [invoice({ journal_entry_id: 'je-sale' })] }
    const sale = entry('je-sale', 'Kundfaktura till Kunden AB, 1042', { entry_date: '2025-03-01' })
    const saleLines = [line('je-sale', '1510', 1250), line('je-sale', '3041', 0, 1000), line('je-sale', '2611', 0, 250)]

    it.each(['cash', 'accrual'])('is tied to the verifikat that clears 1510 (%s)', async (accounting_method) => {
      const { supabase } = books({ ...booked, imported_entries: [sale, payment],
        company_settings: [{ company_id: COMPANY, accounting_method }],
        journal_entry_lines: [...saleLines, line('je-pay', '1930', 1250), line('je-pay', '1510', 0, 1250)] })
      expect(await run(supabase)).toMatchObject({ attached: 1, links: [{ journal_entry_id: 'je-pay' }] })
    })

    it('is left when the payment books the sale again', () => expectLeft({
      ...booked, imported_entries: [sale, payment], journal_entry_lines: [...saleLines, ...cashSale()],
    }))
  })

  it('under faktureringsmetoden, leaves a cash sale for an invoice whose sale is not linked', () =>
    expectLeft({ company_settings: [{ company_id: COMPANY, accounting_method: 'accrual' }] }))

  it('counts a row another run wrote first as linked, and one that failed as failed', async () => {
    const taken = books({}, { answerWrite: () => ({ data: null, error: { code: '23505', message: 'duplicate key' } }) })
    expect(await run(taken.supabase)).toMatchObject({ attached: 1, failed: 0 })
    const refused = books({}, { answerWrite: () => ({ data: null, error: { code: '57014', message: 'statement timeout' } }) })
    expect(await run(refused.supabase)).toMatchObject({ attached: 0, unmatched: 0, failed: 1, documents: 0 })
  })

  describe('the archived PDF', () => {
    it('goes on the payment verifikat', async () => {
      anchor.mockResolvedValue('je-pay')
      expect(await run(books().supabase)).toMatchObject({ attached: 1, documents: 1 })
      expect(anchor).toHaveBeenCalledExactlyOnceWith(expect.anything(), COMPANY, 'inv-1', 'user-1')
    })

    it('is left alone when the invoice has a verifikat of its own, which the document import settled', async () => {
      const { supabase } = books({
        invoices: [invoice({ journal_entry_id: 'je-sale' })],
        journal_entry_lines: [line('je-pay', '1930', 1250), line('je-pay', '1510', 0, 1250)],
      })
      expect(await run(supabase)).toMatchObject({ attached: 1, documents: 0 })
      expect(anchor).not.toHaveBeenCalled()
    })

    it('stays on the invoice when the verifikat already holds a document', async () => {
      const { supabase } = books({ document_attachments: [{ id: 'd-1', company_id: COMPANY, journal_entry_id: 'je-pay',
        original_id: null, is_current_version: true, link_struck_at: null, file_size_bytes: 10, created_at: '2025-04-01' }] })
      expect(await run(supabase)).toMatchObject({ attached: 1, documents: 0 })
      expect(anchor).not.toHaveBeenCalled()
    })

    it.each([{ is_closed: true, locked_at: null }, { is_closed: false, locked_at: '2026-12-30T10:00:00Z' }])(
      'stays on the invoice in a year that takes no documents (%o)', async (lock) => {
        const { supabase } = books({ fiscal_periods: [{ company_id: COMPANY, period_start: '2025-01-01', period_end: '2025-12-31', ...lock }] })
        expect(await run(supabase)).toMatchObject({ attached: 1, documents: 0 })
        expect(anchor).not.toHaveBeenCalled()
      })

    it('never fails the run that tied the invoice', async () => {
      anchor.mockRejectedValue(new Error('storage down'))
      expect(await run(books().supabase)).toMatchObject({ attached: 1, documents: 0 })
    })
  })
})
