/**
 * Booking an outgoing payment against its supplier invoice without a person:
 * which rows count as exact, who the booking is committed as, and what
 * leaves the row a suggestion. The booking itself is bookSupplierBankMatch's
 * (its own suites; the kontantmetoden booking through it is in
 * supplier-payment-auto-book.booking.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeSupplier, makeSupplierInvoice, makeTransaction } from '@/tests/helpers'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { SupplierInvoice } from '@/types'

const { mockBook, mockReview } = vi.hoisted(() => ({ mockBook: vi.fn(), mockReview: vi.fn() }))
vi.mock('../book-supplier-bank-match', () => ({ bookSupplierBankMatch: mockBook }))
vi.mock('@/lib/booking-review/check', () => ({ unattendedSettlementMayMatch: mockReview }))

const {
  SUPPLIER_AUTO_BOOK_ACTOR_LABEL,
  SUPPLIER_AUTO_BOOK_MATCH_METHOD,
  SUPPLIER_AUTO_BOOK_RULE_ID,
  autoBookSupplierPayment,
  supplierInvoiceNamedExactly,
} = await import('../supplier-payment-auto-book')

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const OCR = '4001 2345 6789'

const supplier = makeSupplier({ name: 'Städbolaget AB' })
const invoice = (id: string, overrides: Partial<SupplierInvoice> = {}) =>
  makeSupplierInvoice({
    id,
    status: 'registered',
    currency: 'SEK',
    total: 1250,
    remaining_amount: 1250,
    payment_reference: '400123456789',
    supplier,
    ...overrides,
  })
const row = (overrides: Parameters<typeof makeTransaction>[0] = {}) =>
  makeTransaction({ id: 'tx-1', amount: -1250, currency: 'SEK', reference: OCR, date: '2026-12-01', ...overrides })

describe('supplierInvoiceNamedExactly', () => {
  it('names the one open invoice whose OCR number the row paid, for exactly what is left on it', () => {
    const si = invoice('si-1')
    expect(supplierInvoiceNamedExactly(row(), [si, invoice('si-2', { payment_reference: '999988887777' })])).toBe(si)
    // What is left, not the total: a partly paid invoice paid off.
    const partly = invoice('si-3', { total: 2000, paid_amount: 750, remaining_amount: 1250, status: 'partially_paid' })
    expect(supplierInvoiceNamedExactly(row(), [partly])).toBe(partly)
  })

  it('leaves anything less than exact a suggestion', () => {
    // Another amount, more or less.
    expect(supplierInvoiceNamedExactly(row({ amount: -1249.99 }), [invoice('si-1')])).toBeNull()
    expect(supplierInvoiceNamedExactly(row({ amount: -1300 }), [invoice('si-1')])).toBeNull()
    // Another currency, the same digits.
    expect(supplierInvoiceNamedExactly(row({ currency: 'EUR' }), [invoice('si-1')])).toBeNull()
    // Two open invoices with the same OCR number.
    expect(supplierInvoiceNamedExactly(row(), [invoice('si-1'), invoice('si-2')])).toBeNull()
    // A reference with words in it is a message, not an OCR number.
    expect(supplierInvoiceNamedExactly(row({ reference: 'Faktura 400123456789' }), [invoice('si-1')])).toBeNull()
    expect(supplierInvoiceNamedExactly(row({ reference: null }), [invoice('si-1')])).toBeNull()
    // An invoice whose payment reference is no OCR number.
    expect(supplierInvoiceNamedExactly(row({ reference: '1001' }), [invoice('si-1', { payment_reference: 'Fakt 1001' })])).toBeNull()
    // An invoice that can no longer take a payment, and an incoming row.
    expect(supplierInvoiceNamedExactly(row(), [invoice('si-1', { status: 'paid' })])).toBeNull()
    expect(supplierInvoiceNamedExactly(row({ amount: 1250 }), [invoice('si-1')])).toBeNull()
  })
})

describe('autoBookSupplierPayment', () => {
  let db: ReturnType<typeof createTableMockSupabase>
  const ctx = () => ({ supabase: db.supabase as never, companyId: 'company-1', userId: 'user-1', log })

  function setUp(tx: object | null = row(), si: object | null = invoice('si-1')) {
    db = createTableMockSupabase({ transactions: { data: tx }, supplier_invoices: { data: si } })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockReview.mockResolvedValue(false)
    mockBook.mockResolvedValue({ ok: true, journalEntryId: 'je-1', plan: { newStatus: 'paid' } })
    setUp()
  })

  it('books through the confirm booking as the system, as a match nobody confirmed', async () => {
    let actor: unknown
    mockBook.mockImplementation(async () => {
      actor = getActor()
      return { ok: true, journalEntryId: 'je-1', plan: { newStatus: 'paid' } }
    })

    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toEqual({ ok: true, journalEntryId: 'je-1', invoiceStatus: 'paid' })

    expect(actor).toEqual({ type: 'system', label: SUPPLIER_AUTO_BOOK_ACTOR_LABEL, userId: 'user-1' })
    const args = mockBook.mock.calls[0][1]
    expect(args).toMatchObject({
      userId: 'user-1',
      companyId: 'company-1',
      unattended: true,
      match: { action: 'auto_matched', method: SUPPLIER_AUTO_BOOK_MATCH_METHOD, confidence: 0.98 },
      linkBasis: { basis: 'rule_ocr_reference', evidence: { rule_id: SUPPLIER_AUTO_BOOK_RULE_ID, score: 0.98 } },
    })
    expect(args.transaction.id).toBe('tx-1')
    expect(args.invoice.id).toBe('si-1')
    // The invoice is read with its items: under kontantmetoden the payment books them.
    const select = db.calls.find((c) => c.table === 'supplier_invoices' && c.method === 'select')
    expect(select?.args[0]).toContain('items:supplier_invoice_items(*)')
  })

  it("keeps a key's own actor, so its unattended ceiling still caps the booking", async () => {
    let actor: unknown
    mockBook.mockImplementation(async () => {
      actor = getActor()
      return { ok: true, journalEntryId: 'je-1', plan: { newStatus: 'paid' } }
    })
    await runWithActor({ type: 'api_key', id: 'key-1', userId: 'user-1' } as never, () => autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98))
    expect(actor).toMatchObject({ type: 'api_key', id: 'key-1' })
  })

  it('books nothing when the row or the invoice changed since the batch read them', async () => {
    setUp(row({ journal_entry_id: 'je-other' }))
    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toEqual({ ok: false, code: 'AUTO_BOOK_ROW_NOT_OPEN' })

    setUp(row({ supplier_invoice_id: 'si-1' }))
    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toEqual({ ok: false, code: 'AUTO_BOOK_ROW_NOT_OPEN' })

    setUp(row(), invoice('si-1', { remaining_amount: 250, paid_amount: 1000, status: 'partially_paid' }))
    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toMatchObject({ ok: false, code: 'AUTO_BOOK_NOT_EXACT' })

    setUp(row(), null)
    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toEqual({ ok: false, code: 'AUTO_BOOK_INVOICE_UNREADABLE' })
    expect(mockBook).not.toHaveBeenCalled()
  })

  it('leaves it for a person when a booking review rule may hold what the settlement books', async () => {
    mockReview.mockResolvedValue(true)
    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toEqual({ ok: false, code: 'AUTO_BOOK_BOOKING_REVIEW_RULE' })
    expect(mockBook).not.toHaveBeenCalled()
  })

  it("answers the booking's own refusal, and never throws", async () => {
    mockBook.mockResolvedValueOnce({ ok: false, code: 'MATCH_SI_TX_ALREADY_BOOKED', details: { via: 'concurrent' } })
    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toEqual({
      ok: false,
      code: 'MATCH_SI_TX_ALREADY_BOOKED',
      details: { via: 'concurrent' },
    })
    mockBook.mockRejectedValueOnce(new Error('boom'))
    expect(await autoBookSupplierPayment(ctx(), 'tx-1', 'si-1', 0.98)).toEqual({ ok: false, code: 'UNEXPECTED_ERROR' })
  })
})
