/**
 * Match on arrival at the agent's upload door: gnubok_upload_document and
 * gnubok_complete_document_upload look in the bank once the inbox item exists
 * and answer with the bank row the document looks paid by, as every other
 * door that files an item does. The matcher itself has its own tests
 * (lib/documents/bank-match); here it only records which item it was asked
 * about, and the row it left on the item is read back for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { MINIMAL_PDF } from '@/tests/fixtures/pdf'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  uploadDocument: vi.fn(),
  completePendingDocumentUpload: vi.fn(),
  refreshInboxItemBankMatch: vi.fn(),
  adoptQueuedInboxItem: vi.fn(),
}))
vi.mock('@/lib/documents/bank-match/refresh', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/bank-match/refresh')>()),
  refreshInboxItemBankMatch: mocks.refreshInboxItemBankMatch,
}))
vi.mock('@/lib/documents/queued-inbox-item', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/queued-inbox-item')>()),
  adoptQueuedInboxItem: mocks.adoptQueuedInboxItem,
}))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/documents/inbox-extraction/mirror-extraction', () => ({ mirrorExtractionToDocument: vi.fn() }))
vi.mock('@/lib/suppliers/match-supplier', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suppliers/match-supplier')>()),
  matchSupplierId: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  uploadDocument: mocks.uploadDocument,
  completePendingDocumentUpload: mocks.completePendingDocumentUpload,
}))

import { bankMatchCheckKey, type BankMatchItemRow } from '@/lib/documents/inbox-bank-match'
import { tools } from '../server'

const companyId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const docId = '33333333-3333-4333-8333-333333333333'
const itemId = '44444444-4444-4444-8444-444444444444'
const txId = '55555555-5555-4555-8555-555555555555'

const tool = (name: string) => tools.find((t) => t.name === name)!
const UPLOAD = { file_name: 'kvitto.pdf', file_content_base64: Buffer.from(MINIMAL_PDF).toString('base64') }

/** The item as the matcher leaves it: open, read, and holding its answer. */
function checkedItem(overrides: Record<string, unknown> = {}) {
  const row = {
    id: itemId,
    document_id: docId,
    status: 'received',
    extracted_data: { supplier: { name: 'Pappershandeln' }, invoice: { invoiceDate: '2026-09-24', currency: 'SEK' }, totals: { total: 125 } },
    kind_hint: null,
    matched_supplier_id: null,
    matched_transaction_id: null,
    created_supplier_invoice_id: null,
    created_journal_entry_id: null,
    routed_to_arkiv_at: null,
    bank_match_transaction_id: txId,
    bank_match_basis: 'rule_amount_date',
    bank_match_evidence_level: 'trolig',
    bank_match_no_match_reason: null,
    document_hold: { journal_entry_id: null, entry: null },
    ...overrides,
  }
  return { ...row, bank_match_source_key: bankMatchCheckKey(row as BankMatchItemRow) }
}

const bankRow = {
  id: txId,
  date: '2026-09-25',
  amount: -125,
  currency: 'SEK',
  description: 'KORTKÖP PAPPERSHANDELN',
  merchant_name: 'Pappershandeln',
  journal_entry_id: null,
  is_ignored: false,
  transaction_voucher_links: [],
}

const proposal = {
  transaction_id: txId,
  date: '2026-09-25',
  amount: -125,
  currency: 'SEK',
  counterparty: 'Pappershandeln',
  basis: 'rule_amount_date',
  evidence_level: 'trolig',
}

/**
 * The inbox table: an insert answers the new item, the read that carries
 * bank_match_source_key answers the checked one, the dedupe's lookup by
 * document answers `existing`, and the claims on the bank row are none.
 */
function db(options: { item?: Record<string, unknown> | { error: { message: string } }; existing?: unknown } = {}) {
  const item = options.item ?? checkedItem()
  const inbox: TableMockResolver = (calls) => {
    if (calls.some((c) => c.method === 'insert')) return { data: { id: itemId, status: 'received' } }
    const columns = String(calls.find((c) => c.method === 'select')?.args[0] ?? '')
    if (columns.includes('bank_match_source_key')) return 'error' in item ? { error: item.error } : { data: item }
    if (calls.some((c) => c.method === 'in')) return { data: [] }
    return { data: options.existing ?? null }
  }
  const mock = createTableMockSupabase({
    invoice_inbox_items: inbox,
    transactions: { data: bankRow },
    invoice_payments: { data: [] },
    supplier_invoice_payments: { data: [] },
    document_attachments: { data: { id: docId, journal_entry_id: null, storage_path: 'x', sha256_hash: 'd'.repeat(64), mime_type: 'application/pdf', file_size_bytes: 9, file_name: 'kvitto.pdf' } },
    arrivals: { data: null },
  })
  return { ...mock, client: mock.supabase as unknown as SupabaseClient }
}

const run = (name: string, args: Record<string, unknown>, client: SupabaseClient) =>
  tool(name).execute(args, companyId, userId, client) as Promise<Record<string, unknown>>

beforeEach(() => {
  vi.clearAllMocks()
  mocks.refreshInboxItemBankMatch.mockResolvedValue({ status: 'updated', decision: null, reason: null })
  mocks.adoptQueuedInboxItem.mockResolvedValue(null)
  mocks.uploadDocument.mockResolvedValue({ id: docId, mime_type: 'application/pdf' })
  mocks.completePendingDocumentUpload.mockResolvedValue({
    document: { id: docId, mime_type: 'application/pdf', deduplicated: false },
    buffer: new TextEncoder().encode('%PDF-1.4\n').buffer,
  })
})

describe('an uploaded document is matched to its bank row in the upload', () => {
  it.each([
    ['gnubok_upload_document', UPLOAD],
    ['gnubok_complete_document_upload', { upload_id: docId, file_name: 'kvitto.pdf' }],
  ])('%s looks for the new item and answers the proposed row with the call that links it', async (name, args) => {
    const { client, calls } = db()
    // The item and its reading are in place before the bank is asked.
    mocks.refreshInboxItemBankMatch.mockImplementation(async () => {
      expect(calls.some((c) => c.table === 'invoice_inbox_items' && c.method === 'insert')).toBe(true)
      return { status: 'updated', decision: null, reason: null }
    })
    const result = await run(name, args, client)
    expect(mocks.refreshInboxItemBankMatch).toHaveBeenCalledTimes(1)
    expect(mocks.refreshInboxItemBankMatch).toHaveBeenCalledWith(client, companyId, itemId, expect.anything())
    expect(result).toMatchObject({
      document_id: docId,
      inbox_item_id: itemId,
      status: 'received',
      bank_match: proposal,
      bank_match_no_match_reason: null,
      next: { tool: 'gnubok_attach_document_to_transaction', args: { transaction_id: txId, document_id: docId } },
    })
    expect((result.next as { hint: string }).hint).toContain('a proposal, nothing is linked yet')
    expect((result.next as { hint: string }).hint).not.toContain('ask the user first')
  })

  it('an item Arkiv had already queued, taken over by the upload, is looked for too', async () => {
    const queuedId = '66666666-6666-4666-8666-666666666666'
    mocks.adoptQueuedInboxItem.mockResolvedValue({ id: queuedId, adopted: true, status: 'received', extracted_data: {}, matched_supplier_id: null })
    const { client } = db({ item: checkedItem({ id: queuedId }) })
    const result = await run('gnubok_upload_document', UPLOAD, client)
    expect(mocks.refreshInboxItemBankMatch).toHaveBeenCalledWith(client, companyId, queuedId, expect.anything())
    expect(result).toMatchObject({ inbox_item_id: queuedId, bank_match: { transaction_id: txId } })
  })

  it('the same bytes again look again for the item they already are', async () => {
    mocks.uploadDocument.mockResolvedValue({ id: docId, mime_type: 'application/pdf', deduplicated: true })
    const { client } = db({ existing: { id: itemId, status: 'received', extracted_data: {}, matched_supplier_id: null } })
    const result = await run('gnubok_upload_document', UPLOAD, client)
    expect(mocks.refreshInboxItemBankMatch).toHaveBeenCalledWith(client, companyId, itemId, expect.anything())
    expect(result).toMatchObject({ deduplicated: true, inbox_item_id: itemId, bank_match: { transaction_id: txId } })
  })

  it('a pair that rests on the amount alone says to ask the user', async () => {
    const { client } = db({ item: checkedItem({ bank_match_evidence_level: 'mojlig' }) })
    const result = await run('gnubok_upload_document', UPLOAD, client)
    expect(result).toMatchObject({ bank_match: { evidence_level: 'mojlig' } })
    expect((result.next as { hint: string }).hint).toContain('ask the user first')
  })

  it('no row: says why, and names no next call', async () => {
    const { client } = db({
      item: checkedItem({ bank_match_transaction_id: null, bank_match_basis: null, bank_match_evidence_level: null, bank_match_no_match_reason: 'no_bank_row' }),
    })
    const result = await run('gnubok_upload_document', UPLOAD, client)
    expect(result).toMatchObject({ inbox_item_id: itemId, bank_match: null, bank_match_no_match_reason: 'no_bank_row' })
    // A booked payment is not looked at, so "no row" is not "never paid".
    expect(result.bank_match_note).toContain('open (unbooked) bank transactions only')
    expect(result).not.toHaveProperty('next')
  })

  it.each([
    ['gnubok_upload_document', UPLOAD],
    ['gnubok_complete_document_upload', { upload_id: docId, file_name: 'kvitto.pdf' }],
  ])('%s: a key that may not read bank rows gets none of it, while the match still runs', async (name, args) => {
    const { client, tables } = db()
    const result = await run(name, { ...args, __keyScopes: ['transactions:write'] }, client)
    expect(mocks.refreshInboxItemBankMatch).toHaveBeenCalledWith(client, companyId, itemId, expect.anything())
    expect(result).toMatchObject({ document_id: docId, inbox_item_id: itemId, status: 'received' })
    for (const key of ['bank_match', 'bank_match_no_match_reason', 'bank_match_note', 'next']) expect(result).not.toHaveProperty(key)
    expect(JSON.stringify(result)).not.toContain(txId)
    expect(tables()).not.toContain('transactions')

    const reading = await run(name, { ...args, __keyScopes: ['transactions:write', 'transactions:read'] }, db().client)
    expect(reading).toMatchObject({ bank_match: proposal })
  })

  it('a match that fails, or cannot be read back, never fails the upload', async () => {
    mocks.refreshInboxItemBankMatch.mockRejectedValue(new Error('statement timeout'))
    const { client } = db({ item: { error: { message: 'statement timeout' } } })
    const result = await run('gnubok_upload_document', UPLOAD, client)
    expect(result).toMatchObject({ document_id: docId, inbox_item_id: itemId, status: 'received', bank_match: null, bank_match_no_match_reason: null })
  })

  it('an archive-only upload has no inbox item and asks the bank nothing', async () => {
    const { client } = db()
    const result = await run('gnubok_complete_document_upload', { upload_id: docId, file_name: 'kvitto.pdf', archive_only: true }, client)
    expect(result).toMatchObject({ inbox_item_id: null, archive_only: true })
    expect(result).not.toHaveProperty('bank_match')
    expect(mocks.refreshInboxItemBankMatch).not.toHaveBeenCalled()
  })

  it('the answer is not declared: the frozen tools/list pays nothing for it', () => {
    for (const name of ['gnubok_upload_document', 'gnubok_complete_document_upload']) {
      expect(Object.keys((tool(name).outputSchema as { properties: Record<string, unknown> }).properties)).not.toContain('bank_match')
    }
  })
})
