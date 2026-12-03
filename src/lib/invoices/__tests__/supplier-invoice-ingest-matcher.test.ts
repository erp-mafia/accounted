/**
 * The supplier invoice ingest matcher: the hint a new expense row gets
 * (potential_supplier_invoice_id), and when it gets none.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeSupplier, makeSupplierInvoice, makeTransaction } from '@/tests/helpers'
import { createIngestClaims, type IngestBatch } from '@/lib/transactions/ingest-matcher'
import type { IngestResult, RawTransaction, SupplierInvoice } from '@/types'
import { supplierInvoiceIngestMatcher } from '../supplier-invoice-ingest-matcher'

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
