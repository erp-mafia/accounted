import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

// Resend redelivers a webhook that has not answered in time while the first
// run is still extracting, so two runs of one mail can meet at the inbox
// insert. These tests drive processArchivedDocument straight to that insert:
// no AI entitlement means no extraction, so the queue is the sandbox lookup,
// the insert and (on a collision) the lookup of the row that won.

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, hasCapability: vi.fn().mockResolvedValue(false) }
})
vi.mock('@/lib/suppliers/match-supplier', () => ({ matchSupplierId: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/documents/inbox-extraction/mirror-extraction', () => ({ mirrorExtractionToDocument: vi.fn() }))
vi.mock('@/lib/operations/inbox-bank-match', () => ({ proposeBankMatchForInboxItem: vi.fn() }))
// No Arkiv-queued item on the document (crm#1413 takeover is tested in
// queued-item-takeover.test.ts): the door files its own row.
vi.mock('@/lib/documents/queued-inbox-item', () => ({ adoptQueuedInboxItem: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/processing-history/append', () => ({
  appendProcessingHistory: vi.fn().mockResolvedValue(undefined),
}))

import { processArchivedDocument } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { mirrorExtractionToDocument } from '@/lib/documents/inbox-extraction/mirror-extraction'

const FILE = { name: 'kvitto.png', buffer: new ArrayBuffer(8), type: 'image/png' }
const DOC = { id: 'doc-1', mime_type: 'image/png' }
const EMAIL_META = { from: 'billing@supplier.example', resendEmailId: 'em_1', resendAttachmentId: 'att_1' }
const UNIQUE_VIOLATION = {
  code: '23505',
  message: 'duplicate key value violates unique constraint "idx_invoice_inbox_items_company_resend_email_attachment"',
}
const FILED_ROW = {
  id: 'item-first',
  status: 'received',
  document_id: 'doc-1',
  extracted_data: { supplier: { name: null } },
  matched_supplier_id: null,
  matched_transaction_id: null,
}

// What the webhook leaves at the delivery key when a delivery could not take
// the attachment in (index.ts, the catch of the attachment loop): an error
// row that holds no document.
const FAILURE_ROW = {
  id: 'err-1',
  status: 'error',
  document_id: null,
  extracted_data: null,
  matched_supplier_id: null,
  matched_transaction_id: null,
}
const NEW_ROW = { id: 'item-new', status: 'received', matched_supplier_id: null, matched_transaction_id: null }

function run(supabase: unknown, emailMeta: Record<string, unknown> | undefined, source: 'email' | 'upload' = 'email') {
  return processArchivedDocument(supabase as never, 'user-1', 'company-1', DOC, FILE, source, emailMeta)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('processArchivedDocument and an overlapping email delivery', () => {
  it('files the row on the first delivery', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings: not a sandbox
    enqueue({ data: { id: 'item-new', status: 'received', matched_supplier_id: null, matched_transaction_id: null } })

    const result = await run(supabase, EMAIL_META)

    expect(result).toMatchObject({ inbox_item_id: 'item-new', status: 'received' })
    expect(result).not.toHaveProperty('duplicate')
    expect(findCall('invoice_inbox_items', 'insert')?.[0]).toMatchObject({
      resend_email_id: 'em_1',
      resend_attachment_id: 'att_1',
    })
    expect(mirrorExtractionToDocument).toHaveBeenCalledOnce()
  })

  it('returns the row the other delivery filed when the insert hits the delivery key', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings
    enqueue({ data: null, error: UNIQUE_VIOLATION }) // the other delivery won the insert
    enqueue({ data: [FILED_ROW] }) // ... and this is its row

    const result = await run(supabase, EMAIL_META)

    expect(result).toMatchObject({
      inbox_item_id: 'item-first',
      document_id: 'doc-1',
      duplicate: true,
      skip_reason: 'duplicate_delivery',
    })
    // Looked up by exactly the key that collided, scoped to the company.
    const eqs = findCalls('invoice_inbox_items', 'eq')
    expect(eqs).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['resend_email_id', 'em_1'],
        ['resend_attachment_id', 'att_1'],
      ]),
    )
    // The winner owns the reading on the document; the loser writes nothing.
    expect(mirrorExtractionToDocument).not.toHaveBeenCalled()
  })

  it('files its row in place of the error row an overlapping delivery left for the same attachment', async () => {
    // One delivery failed on the attachment and wrote its error row; this one
    // archived the file. The row used to be read as "already filed": the
    // document stayed without an inbox item and the Inkorg asked for the file
    // again.
    const { supabase, enqueue, calls, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // company_settings
    enqueue({ data: null, error: UNIQUE_VIOLATION }) // the error row holds the delivery key
    enqueue({ data: [FAILURE_ROW] }) // ... this one
    enqueue({ data: [{ id: 'err-1' }] }) // it is removed
    enqueue({ data: NEW_ROW }) // and the row is filed

    const result = await run(supabase, EMAIL_META)

    expect(result).toMatchObject({
      inbox_item_id: 'item-new',
      document_id: 'doc-1',
      status: 'received',
      replaced_item_id: 'err-1',
    })
    expect(result).not.toHaveProperty('duplicate')
    // Removed by id, inside the company, and only while it is still an error
    // row without a document that nothing holds (a supplier invoice, a
    // verifikat, a bank row).
    const removal = calls.findIndex((c) => c.table === 'invoice_inbox_items' && c.method === 'delete')
    expect(removal).toBeGreaterThan(-1)
    expect(calls.slice(removal + 1, removal + 8).map((c) => [c.method, ...c.args])).toEqual([
      ['eq', 'id', 'err-1'],
      ['eq', 'company_id', 'company-1'],
      ['eq', 'status', 'error'],
      ['is', 'document_id', null],
      ['is', 'created_supplier_invoice_id', null],
      ['is', 'created_journal_entry_id', null],
      ['is', 'matched_transaction_id', null],
    ])
    expect(findCalls('invoice_inbox_items', 'insert')).toHaveLength(2)
    // This delivery owns the reading on the document.
    expect(mirrorExtractionToDocument).toHaveBeenCalledOnce()
  })

  it('names no replaced row when the error row was already gone', async () => {
    // Another delivery took the row away first: that one names it.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: UNIQUE_VIOLATION })
    enqueue({ data: [FAILURE_ROW] })
    enqueue({ data: [] }) // nothing left to remove
    enqueue({ data: NEW_ROW })

    const result = await run(supabase, EMAIL_META)

    expect(result).toMatchObject({ inbox_item_id: 'item-new', status: 'received' })
    expect(result).not.toHaveProperty('replaced_item_id')
  })

  it('returns the row a third delivery filed while the error row was being replaced, and still names the replaced row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: UNIQUE_VIOLATION })
    enqueue({ data: [FAILURE_ROW] })
    enqueue({ data: [{ id: 'err-1' }] }) // removed
    enqueue({ data: null, error: UNIQUE_VIOLATION }) // another delivery filed in between
    enqueue({ data: [FILED_ROW] })

    const result = await run(supabase, EMAIL_META)

    expect(result).toMatchObject({
      inbox_item_id: 'item-first',
      duplicate: true,
      skip_reason: 'duplicate_delivery',
      replaced_item_id: 'err-1',
    })
    expect(mirrorExtractionToDocument).not.toHaveBeenCalled()
  })

  it('still throws when the error row could not be taken away', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: UNIQUE_VIOLATION })
    enqueue({ data: [FAILURE_ROW] })
    enqueue({ data: null, error: { message: 'delete failed' } })
    enqueue({ data: null, error: UNIQUE_VIOLATION }) // the key is still taken
    enqueue({ data: [FAILURE_ROW] })

    await expect(run(supabase, EMAIL_META)).rejects.toThrow(/^Failed to create inbox item: duplicate key/)
    // One replacement at most: no third insert.
    expect(findCalls('invoice_inbox_items', 'insert')).toHaveLength(2)
  })

  it('leaves a row that is not an error row, also when it holds no document: it is another delivery\'s filing', async () => {
    // A filed row whose document was removed later keeps its status.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: UNIQUE_VIOLATION })
    enqueue({ data: [{ ...FILED_ROW, document_id: null }] })

    const result = await run(supabase, EMAIL_META)

    expect(result).toMatchObject({ inbox_item_id: 'item-first', duplicate: true, skip_reason: 'duplicate_delivery' })
    expect(findCalls('invoice_inbox_items', 'delete')).toHaveLength(0)
    expect(findCalls('invoice_inbox_items', 'insert')).toHaveLength(1)
  })

  it('leaves an error row that holds a document: it is another delivery\'s filing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: UNIQUE_VIOLATION })
    enqueue({ data: [{ ...FAILURE_ROW, id: 'item-unread', document_id: 'doc-1' }] })

    const result = await run(supabase, EMAIL_META)

    expect(result).toMatchObject({ inbox_item_id: 'item-unread', duplicate: true, skip_reason: 'duplicate_delivery' })
    expect(findCalls('invoice_inbox_items', 'delete')).toHaveLength(0)
    expect(findCalls('invoice_inbox_items', 'insert')).toHaveLength(1)
  })

  it('still throws when the colliding row cannot be found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: UNIQUE_VIOLATION })
    enqueue({ data: [] })

    await expect(run(supabase, EMAIL_META)).rejects.toThrow(/^Failed to create inbox item: duplicate key/)
  })

  it('throws any other insert error without looking for a delivery', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: { code: '23503', message: 'insert or update violates foreign key constraint' } })

    await expect(run(supabase, EMAIL_META)).rejects.toThrow('Failed to create inbox item: insert or update violates foreign key constraint')
    expect(findCalls('invoice_inbox_items', 'limit')).toHaveLength(0)
  })

  it('throws a unique violation that carries no delivery key (web upload)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null })
    enqueue({ data: null, error: UNIQUE_VIOLATION })

    await expect(run(supabase, undefined, 'upload')).rejects.toThrow(/^Failed to create inbox item/)
    expect(findCalls('invoice_inbox_items', 'limit')).toHaveLength(0)
  })
})
