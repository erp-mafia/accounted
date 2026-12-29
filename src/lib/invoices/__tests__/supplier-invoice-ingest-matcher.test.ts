/**
 * The supplier invoice ingest matcher: the hint a new expense row gets
 * (potential_supplier_invoice_id), and when it gets none; and for a company
 * on SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS, the exact OCR payment it books.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeSupplier, makeSupplierInvoice, makeTransaction } from '@/tests/helpers'
import { createIngestClaims, type IngestBatch } from '@/lib/transactions/ingest-matcher'
import type { IngestResult, RawTransaction, SupplierInvoice } from '@/types'

const { mockAutoBook } = vi.hoisted(() => ({ mockAutoBook: vi.fn() }))
vi.mock('../supplier-payment-auto-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../supplier-payment-auto-book')>()),
  autoBookSupplierPayment: mockAutoBook,
}))

const { mockTurnedDown } = vi.hoisted(() => ({ mockTurnedDown: vi.fn() }))
vi.mock('@/lib/reconciliation/rejected-pairs', () => ({ readRejectedSupplierInvoices: mockTurnedDown }))

const { supplierInvoiceIngestMatcher } = await import('../supplier-invoice-ingest-matcher')

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

const cleaning = makeSupplier({ name: 'Städbolaget AB', bankgiro: null, plusgiro: null })
const windows = makeSupplier({ name: 'Fönsterputsarna AB', bankgiro: null, plusgiro: null })
const invoice = (id: string, overrides: Partial<SupplierInvoice> = {}) =>
  makeSupplierInvoice({
    id,
    status: 'registered',
    total: 640,
    remaining_amount: 640,
    invoice_date: '2026-10-01',
    due_date: '2026-10-31',
    supplier: cleaning,
    ...overrides,
  })

function setup(supplierInvoices: SupplierInvoice[]) {
  const updates: unknown[] = []
  const query = {
    update: (payload: unknown) => {
      updates.push(payload)
      return query
    },
    eq: () => Promise.resolve({ error: null }),
  }
  const result = { auto_matched_invoices: 0 } as IngestResult
  const logMatch = vi.fn(async () => undefined)
  const batch = {
    supabase: { from: () => query },
    companyId: 'company-1',
    userId: 'user-1',
    log,
    result,
    claims: createIngestClaims(),
    pools: { customerInvoices: async () => ({ invoices: [] }), supplierInvoices },
    logMatch,
  } as unknown as IngestBatch
  return { batch, updates, result, logMatch }
}

const raw = {} as RawTransaction
const row = (description: string, overrides: Parameters<typeof makeTransaction>[0] = {}, reread = false) => ({
  tx: makeTransaction({ id: 'tx-1', amount: -640, date: '2026-10-10', description, original_description: description, merchant_name: null, ...overrides }),
  raw,
  reread,
})

beforeEach(() => {
  vi.clearAllMocks()
  mockTurnedDown.mockResolvedValue(new Map())
})

describe('supplierInvoiceIngestMatcher, an invoice a person has turned down for the row', () => {
  it('is not hinted again when the row is re-read', async () => {
    mockTurnedDown.mockResolvedValue(new Map([['tx-1', new Set(['si-a'])]]))
    const pool = [invoice('si-a')]
    const { batch, updates, logMatch } = setup(pool)

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning', {}, true))).toBe('none')

    expect(mockTurnedDown).toHaveBeenCalledWith(batch.supabase, 'company-1', ['tx-1'])
    expect(updates).toEqual([])
    expect(logMatch).not.toHaveBeenCalled()
    // Still open for the row that did pay it.
    expect(batch.pools.supplierInvoices).toBe(pool)
    expect(batch.claims.has('supplier_invoice', 'si-a')).toBe(false)
  })

  it('no longer ties with the invoice the row did pay', async () => {
    mockTurnedDown.mockResolvedValue(new Map([['tx-1', new Set(['si-a'])]]))
    const { batch, updates } = setup([invoice('si-a'), invoice('si-b')])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning', {}, true))).toBe('explained')

    expect(updates).toEqual([{ potential_supplier_invoice_id: 'si-b' }])
    expect(batch.pools.supplierInvoices.map((inv) => inv.id)).toEqual(['si-a'])
  })

  it('is not booked by its OCR number either', async () => {
    vi.stubEnv('SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS', 'company-1')
    mockTurnedDown.mockResolvedValue(new Map([['tx-1', new Set(['si-a'])]]))
    const { batch, updates } = setup([invoice('si-a', { payment_reference: '400123456789' })])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning', { reference: '400123456789' }, true))).toBe('none')

    expect(mockAutoBook).not.toHaveBeenCalled()
    expect(updates).toEqual([])
    vi.unstubAllEnvs()
  })

  it('leaves the other invoice with the same OCR number a suggestion, never a booking', async () => {
    vi.stubEnv('SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS', 'company-1')
    mockTurnedDown.mockResolvedValue(new Map([['tx-1', new Set(['si-a'])]]))
    const { batch, updates } = setup([
      invoice('si-a', { payment_reference: '400123456789' }),
      invoice('si-b', { payment_reference: '400123456789' }),
    ])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning', { reference: '400123456789' }, true))).toBe('explained')

    expect(mockAutoBook).not.toHaveBeenCalled()
    expect(updates).toEqual([{ potential_supplier_invoice_id: 'si-b' }])
    vi.unstubAllEnvs()
  })

  it('holds for the same OCR number in another spelling on the invoice that was turned down', async () => {
    vi.stubEnv('SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS', 'company-1')
    mockTurnedDown.mockResolvedValue(new Map([['tx-1', new Set(['si-a'])]]))
    const { batch, updates } = setup([
      invoice('si-a', { payment_reference: '4001-2345 6789' }),
      invoice('si-b', { payment_reference: '400123456789' }),
    ])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning', { reference: '400123456789' }, true))).toBe('explained')

    expect(mockAutoBook).not.toHaveBeenCalled()
    expect(updates).toEqual([{ potential_supplier_invoice_id: 'si-b' }])
    vi.unstubAllEnvs()
  })

  it('costs a new row no read: nothing has been turned down for it', async () => {
    const { batch } = setup([invoice('si-a')])

    await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning'))

    expect(mockTurnedDown).not.toHaveBeenCalled()
  })
})

describe('supplierInvoiceIngestMatcher', () => {
  it('gives no hint when the amount fits two open invoices and nothing else tells them apart', async () => {
    const pool = [invoice('si-a'), invoice('si-b', { supplier: windows })]
    const { batch, updates, result, logMatch } = setup(pool)

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning'))).toBe('none')

    expect(updates).toEqual([])
    expect(logMatch).not.toHaveBeenCalled()
    expect(result.auto_matched_invoices).toBe(0)
    // Neither invoice is claimed: the next row of the batch may still fit one.
    expect(batch.pools.supplierInvoices).toBe(pool)
    expect(batch.claims.has('supplier_invoice', 'si-a')).toBe(false)
  })

  it('gives no hint for one supplier\'s two invoices of the amount', async () => {
    const { batch, updates } = setup([invoice('si-september', { invoice_date: '2026-09-15', due_date: '2026-10-15' }), invoice('si-october')])

    // The text names the supplier, which both invoices share.
    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('STÄDBOLAGET AB'))).toBe('none')

    expect(updates).toEqual([])
  })

  it('gives no hint when the text names one of the two suppliers', async () => {
    // A name word is found inside longer words too, so it does not decide.
    const { batch, updates } = setup([invoice('si-a'), invoice('si-b', { supplier: windows })])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('FÖNSTERPUTSARNA'))).toBe('none')

    expect(updates).toEqual([])
  })

  it('hints the one invoice of the amount, and claims it, as before', async () => {
    const { batch, updates, result, logMatch } = setup([invoice('si-a'), invoice('si-other', { total: 641, remaining_amount: 641 })])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, row('Bg-betalning'))).toBe('explained')

    expect(updates).toEqual([{ potential_supplier_invoice_id: 'si-a' }])
    expect(logMatch).toHaveBeenCalledWith('tx-1', 'auto_suggested', {
      supplierInvoiceId: 'si-a',
      matchConfidence: 0.85,
      matchMethod: 'amount_date',
    })
    expect(result.auto_matched_invoices).toBe(1)
    expect(batch.pools.supplierInvoices.map((inv) => inv.id)).toEqual(['si-other'])
  })

  it('leaves the hint a re-read row carries when the new reading is a tie', async () => {
    const { batch, updates } = setup([invoice('si-a'), invoice('si-b', { supplier: windows })])

    const outcome = await supplierInvoiceIngestMatcher.match(
      batch,
      undefined,
      row('Bg-betalning', { potential_supplier_invoice_id: 'si-a' }, true),
    )

    expect(outcome).toBe('none')
    expect(updates).toEqual([])
  })
})

describe('supplierInvoiceIngestMatcher, a row paid to another OCR number', () => {
  const OCR = '1234567897'
  const OTHER_OCR = '9876543217'
  const paidTo = (reference: string | null, overrides: Parameters<typeof makeTransaction>[0] = {}) => row('Bg-betalning', { reference, ...overrides })

  it('hints nothing, and keeps the row from the rules that book on their own', async () => {
    const pool = [invoice('si-a', { payment_reference: OCR })]
    const { batch, updates, result, logMatch } = setup(pool)

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, paidTo(OTHER_OCR))).toBe('explained')

    expect(updates).toEqual([])
    expect(logMatch).not.toHaveBeenCalled()
    expect(result.auto_matched_invoices).toBe(0)
    // Still open for the row that does pay it.
    expect(batch.pools.supplierInvoices).toBe(pool)
    expect(batch.claims.has('supplier_invoice', 'si-a')).toBe(false)
  })

  it('keeps it from them beside a weak hint for another invoice too', async () => {
    const weak = invoice('si-b', { total: 642, remaining_amount: 642, supplier: windows })
    const { batch, updates } = setup([invoice('si-a', { payment_reference: OCR }), weak])
    const tx = paidTo(OTHER_OCR, { description: 'Fönsterputsarna', original_description: 'Fönsterputsarna' })

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, tx)).toBe('explained')
    expect(updates).toEqual([{ potential_supplier_invoice_id: 'si-b' }])
  })

  it('leaves the row to the passes after it when more than the OCR number differs', async () => {
    const otherAmount = setup([invoice('si-a', { payment_reference: OCR, total: 700, remaining_amount: 700 })])
    expect(await supplierInvoiceIngestMatcher.match(otherAmount.batch, undefined, paidTo(OTHER_OCR))).toBe('none')

    const claimed = setup([invoice('si-a', { payment_reference: OCR })])
    claimed.batch.claims.add('supplier_invoice', 'si-a')
    expect(await supplierInvoiceIngestMatcher.match(claimed.batch, undefined, paidTo(OTHER_OCR))).toBe('none')
  })
})

describe('supplierInvoiceIngestMatcher, exact OCR payments (SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS)', () => {
  const OCR = '400123456789'
  const ocrInvoice = (id: string, overrides: Partial<SupplierInvoice> = {}) =>
    invoice(id, { payment_reference: OCR, total: 1250, remaining_amount: 1250, ...overrides })
  const ocrRow = (overrides: Parameters<typeof makeTransaction>[0] = {}) =>
    row('Bg-betalning', { amount: -1250, reference: '4001 2345 6789', ...overrides })

  beforeEach(() => {
    vi.stubEnv('SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS', 'company-1')
    mockAutoBook.mockResolvedValue({ ok: true, journalEntryId: 'je-1', invoiceStatus: 'paid' })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('books the one invoice the OCR number names for exactly what is left, and writes no hint', async () => {
    const pool = [ocrInvoice('si-a'), invoice('si-other', { total: 99, remaining_amount: 99 })]
    const { batch, updates, result, logMatch } = setup(pool)

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, ocrRow())).toBe('explained')

    expect(mockAutoBook).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      'tx-1',
      'si-a',
      0.98,
    )
    expect(updates).toEqual([])
    expect(logMatch).not.toHaveBeenCalled()
    expect(result.auto_matched_invoices).toBe(1)
    expect(batch.claims.has('supplier_invoice', 'si-a')).toBe(true)
    expect(batch.pools.supplierInvoices.map((inv) => inv.id)).toEqual(['si-other'])
  })

  it('leaves the hint when the booking is refused, as without the switch', async () => {
    mockAutoBook.mockResolvedValue({ ok: false, code: 'MATCH_SI_UNATTENDED_FILED_VAT_PERIOD' })
    const { batch, updates, logMatch } = setup([ocrInvoice('si-a')])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, ocrRow())).toBe('explained')

    expect(updates).toEqual([{ potential_supplier_invoice_id: 'si-a' }])
    expect(logMatch).toHaveBeenCalledWith('tx-1', 'auto_suggested', {
      supplierInvoiceId: 'si-a',
      matchConfidence: 0.98,
      matchMethod: 'payment_reference',
    })
  })

  it('only suggests anything less than exact: another amount, two invoices with the OCR, amount and giro', async () => {
    const partial = setup([ocrInvoice('si-a')])
    await supplierInvoiceIngestMatcher.match(partial.batch, undefined, ocrRow({ amount: -1000 }))
    expect(partial.updates).toEqual([{ potential_supplier_invoice_id: 'si-a' }])

    // Two open invoices print the same OCR number; the giro the row was paid
    // to tells them apart for the hint, but not for a booking.
    const giroSupplier = makeSupplier({ name: 'Fönsterputsarna AB', bankgiro: '5555-1234' })
    const twins = setup([ocrInvoice('si-a'), ocrInvoice('si-b', { supplier: giroSupplier })])
    await supplierInvoiceIngestMatcher.match(twins.batch, undefined, ocrRow({ description: 'BG 55551234', original_description: 'BG 55551234' }))
    expect(twins.updates).toEqual([{ potential_supplier_invoice_id: 'si-b' }])

    const giro = setup([invoice('si-a', { total: 1250, remaining_amount: 1250, supplier: giroSupplier })])
    await supplierInvoiceIngestMatcher.match(giro.batch, undefined, ocrRow({ reference: null, description: 'BG 55551234', original_description: 'BG 55551234' }))
    expect(giro.updates).toEqual([{ potential_supplier_invoice_id: 'si-a' }])

    expect(mockAutoBook).not.toHaveBeenCalled()
  })

  it('books nothing for a company off the switch', async () => {
    vi.stubEnv('SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS', 'another-company')
    const { batch, updates } = setup([ocrInvoice('si-a')])

    expect(await supplierInvoiceIngestMatcher.match(batch, undefined, ocrRow())).toBe('explained')

    expect(mockAutoBook).not.toHaveBeenCalled()
    expect(updates).toEqual([{ potential_supplier_invoice_id: 'si-a' }])
  })
})
