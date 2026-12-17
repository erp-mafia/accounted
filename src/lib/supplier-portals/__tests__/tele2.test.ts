import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const fileInboxDelivery = vi.hoisted(() => vi.fn())
const recordDocumentArrival = vi.hoisted(() => vi.fn())
vi.mock('@/lib/digital-mailboxes/receive', () => ({ inboxServices: async () => ({ fileInboxDelivery }) }))
vi.mock('@/lib/intake/arrivals', () => ({ recordDocumentArrival }))
const matchSupplierId = vi.hoisted(() => vi.fn())
vi.mock('@/lib/suppliers/match-supplier', () => ({ matchSupplierId }))

import { Tele2BundleSchema, fileTele2Invoices, tele2Extraction, tele2InvoiceReview, tele2KnownNumbers, type Tele2Bundle } from '../tele2'

const log = { warn: vi.fn(), error: vi.fn() }

type ItemRow = { status: string; extraction_skipped: boolean; extracted_data: unknown; matched_supplier_id: string | null }

/**
 * arrivals reads answer from `refs` (source_ref values of earlier Tele2 filings); an inbox item
 * reads as `item` (filed without a model unless given) and its update is recorded.
 */
function supabaseStub(refs: string[], item: ItemRow | null = { status: 'received', extraction_skipped: true, extracted_data: null, matched_supplier_id: null }) {
  const filters: Array<[string, string, unknown]> = []
  const updates: Array<Record<string, unknown>> = []
  const table = (name: string) => {
    const chain: Record<string, unknown> = {}
    const self = () => chain
    chain.select = self
    chain.order = self
    chain.limit = self
    chain.ilike = self
    chain.eq = (col: string, val: unknown) => { filters.push(['eq', col, val]); return chain }
    chain.like = (col: string, val: unknown) => { filters.push(['like', col, val]); return chain }
    chain.maybeSingle = async () => ({ data: item, error: null })
    chain.update = (payload: Record<string, unknown>) => { updates.push(payload); return chain }
    chain.then = (resolve: (v: unknown) => unknown) => resolve(
      name === 'arrivals' ? { data: refs.map(source_ref => ({ source_ref })), error: null }
        : name === 'invoice_inbox_items' ? { data: item ? [{ id: 'item-earlier' }] : [], error: null }
          : { data: [], error: null })
    return chain
  }
  return { client: { from: table } as unknown as SupabaseClient, filters, updates }
}

const pdf = (n: string) => Buffer.from(`%PDF-1.4 invoice ${n}`)
const invoice = (key: string, date: string | null, body = pdf(key)) => ({
  key, number: /^\d+$/.test(key) ? key : null, date, dueDate: null, total: 1249, vat: 249.8, ocr: null, orgNumber: null, plusgiro: null, bankgiro: null,
  fileName: `Tele2 - ${key}.pdf`, sha256: createHash('sha256').update(body).digest('hex'), pdf: body.toString('base64'),
})
const ctx = (supabase: SupabaseClient) => ({ supabase, companyId: 'company-1', userId: 'user-1', log })

describe('Tele2 invoices into the Inkorg', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let n = 0
    fileInboxDelivery.mockImplementation(async () => ({ document_id: `doc-${++n}`, inbox_item_id: `item-${n}`, deduplicated: false }))
  })

  it('the bundle schema takes what the worker sends, with unread fields as null', () => {
    const bundle: Tele2Bundle = { source: 'tele2', invoices: [invoice('9100000001', '2026-11-05'), invoice(`sha256:${'a'.repeat(64)}`, null)] }
    expect(Tele2BundleSchema.safeParse(bundle).success).toBe(true)
    expect(Tele2BundleSchema.safeParse({ ...bundle, invoices: [{ ...bundle.invoices[0], key: '12' }] }).success).toBe(false)
  })

  it('files each chosen invoice once, as a supplier invoice from Tele2 with a portal arrival keyed tele2:<key>', async () => {
    const { client } = supabaseStub(['tele2:9100000002'])
    const bundle: Tele2Bundle = { source: 'tele2', invoices: [invoice('9100000003', '2026-12-05'), invoice('9100000001', '2026-10-05'), invoice('9100000002', '2026-11-05')] }
    const results = await fileTele2Invoices(ctx(client), bundle, ['9100000001', '9100000002'])
    expect(results.map(r => [r.key, r.outcome])).toEqual([['9100000001', 'filed'], ['9100000002', 'already']])
    // The earlier filing's item is found again, so Registrera opens it.
    expect(results[1]!.inboxItemId).toBe('item-earlier')
    expect(fileInboxDelivery).toHaveBeenCalledTimes(1)
    expect(fileInboxDelivery.mock.calls[0]![1]).toMatchObject({
      userId: 'user-1', companyId: 'company-1', kindHint: 'supplier_invoice', senderName: 'Tele2',
      file: { name: 'Tele2 - 9100000001.pdf', type: 'application/pdf' },
      channelContext: { intake_source: 'portal', external_ref: '9100000001' },
    })
    expect(recordDocumentArrival.mock.calls[0]![1]).toMatchObject({
      source: 'portal', sourceRef: 'tele2:9100000001', documentId: 'doc-1', inboxItemId: 'item-1', fetchedBy: { type: 'user', user_id: 'user-1' },
    })
  })

  it('refuses a PDF whose bytes do not match its checksum, and goes on with the others', async () => {
    const { client } = supabaseStub([])
    const tampered = { ...invoice('9100000001', '2026-10-05'), pdf: pdf('other').toString('base64') }
    const results = await fileTele2Invoices(ctx(client), { source: 'tele2', invoices: [tampered, invoice('9100000002', '2026-11-05')] })
    expect(results.map(r => [r.key, r.outcome])).toEqual([['9100000001', 'failed'], ['9100000002', 'filed']])
    expect(fileInboxDelivery).toHaveBeenCalledTimes(1)
  })

  it('a PDF the Inkorg already holds counts as already there', async () => {
    const { client } = supabaseStub([])
    fileInboxDelivery.mockResolvedValueOnce({ document_id: 'doc-9', inbox_item_id: 'item-9', deduplicated: true })
    const results = await fileTele2Invoices(ctx(client), { source: 'tele2', invoices: [invoice('9100000001', '2026-10-05')] })
    expect(results[0]!.outcome).toBe('already')
    // Recorded anyway, so the next fetch skips it without asking the Inkorg.
    expect(recordDocumentArrival).toHaveBeenCalledTimes(1)
  })

  it('the review marks invoices already filed, sorted by date, without PDF bytes', async () => {
    const { client } = supabaseStub(['tele2:9100000002'])
    const rows = await tele2InvoiceReview(client, 'company-1', { source: 'tele2', invoices: [invoice('9100000002', '2026-11-05'), invoice('9100000001', '2026-10-05')] })
    expect(rows.map(r => [r.key, r.filed])).toEqual([['9100000001', false], ['9100000002', true]])
    expect(rows.every(r => !('pdf' in r) && !('sha256' in r))).toBe(true)
  })

  it('the worker is told only the invoice numbers already filed, never PDF hashes', async () => {
    const { client, filters } = supabaseStub(['tele2:9100000002', `tele2:sha256:${'b'.repeat(64)}`, 'tele2:9100000001'])
    expect(await tele2KnownNumbers(client, 'company-1')).toEqual(['9100000002', '9100000001'])
    expect(filters).toContainEqual(['eq', 'source', 'portal'])
    expect(filters).toContainEqual(['like', 'source_ref', 'tele2:%'])
  })

  it('fills the Inkorg reading from the PDF, matched to the Tele2 supplier, when no model read it', async () => {
    const { client, updates } = supabaseStub([])
    matchSupplierId.mockResolvedValueOnce('supplier-tele2')
    const one = { ...invoice('9100000001', '2026-11-05'), dueDate: '2026-11-28', ocr: '9100000001', orgNumber: '559900-0001', plusgiro: '1234567-8', bankgiro: null }
    await fileTele2Invoices(ctx(client), { source: 'tele2', invoices: [one] })
    expect(matchSupplierId).toHaveBeenCalledWith(client, 'company-1', { orgNumber: '559900-0001', name: 'Tele2 Sverige AB' })
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      extraction_skipped: false,
      matched_supplier_id: 'supplier-tele2',
      extracted_data: {
        documentKind: 'supplier_invoice',
        supplier: { name: 'Tele2 Sverige AB', orgNumber: '559900-0001', plusgiro: '1234567-8' },
        invoice: { invoiceNumber: '9100000001', invoiceDate: '2026-11-05', dueDate: '2026-11-28', paymentReference: '9100000001' },
        totals: { subtotal: 999.2, vatAmount: 249.8, total: 1249 },
        vatBreakdown: [{ rate: 25, base: 999.2, amount: 249.8 }],
      },
    })
  })

  it('leaves an item a model is reading, or has read, as it is', async () => {
    for (const item of [
      { status: 'processing', extraction_skipped: false, extracted_data: null, matched_supplier_id: null },
      { status: 'received', extraction_skipped: false, extracted_data: { invoice: { invoiceNumber: 'X1' } }, matched_supplier_id: 's' },
    ]) {
      const { client, updates } = supabaseStub([], item)
      const results = await fileTele2Invoices(ctx(client), { source: 'tele2', invoices: [invoice('9100000001', '2026-11-05')] })
      expect(results[0]!.outcome).toBe('filed')
      expect(updates).toHaveLength(0)
    }
  })

  it('a reading that cannot be saved does not undo the filing', async () => {
    const { client } = supabaseStub([], null)
    const failing = { ...client, from: (name: string) => name === 'invoice_inbox_items' ? { select: () => { throw new Error('down') } } : client.from(name) } as unknown as SupabaseClient
    const results = await fileTele2Invoices(ctx(failing), { source: 'tele2', invoices: [invoice('9100000001', '2026-11-05')] })
    expect(results[0]!.outcome).toBe('filed')
    expect(log.warn).toHaveBeenCalled()
  })

  it('without VAT the reading has no breakdown and no subtotal', () => {
    const reading = tele2Extraction({ ...invoice('9100000001', null), vat: null, orgNumber: null, plusgiro: null, bankgiro: null })
    expect(reading.totals).toMatchObject({ subtotal: null, vatAmount: null, total: 1249 })
    expect(reading.vatBreakdown).toEqual([])
  })
})
