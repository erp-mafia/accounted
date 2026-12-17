/**
 * The receipt hunt's door, pinned for the inflow sorter (lib/intake/sorter.ts):
 * what ingestMailCandidate files for a hunted receipt (the archived file, the
 * inbox row with its mail_file_key and receipt identity, the history, the
 * arrival, and the pairing material it hands back for the staged match to the
 * hunted bank row) is the same with the inflow_sorter switch off and on. With
 * it on, the one write more is the sorter's decision columns on the item it
 * just filed, filtered by company: the hunt files with its own insert, and
 * calls sortInboxItem after it, as uploadAndExtract does for the mail doors.
 * The archive, the extraction on upload, the supplier match and the history
 * are mocked; the hunt's filing and the sorter run as in production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import type { MailCandidate } from '@/lib/mail-search/service'

vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-id') }))
vi.mock('@/lib/suppliers/match-supplier', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suppliers/match-supplier')>()),
  matchSupplierId: vi.fn(),
}))
const fetchAttachment = vi.hoisted(() => vi.fn())
vi.mock('@/lib/mail-search/service', () => ({
  getMailSearchService: () => ({ fetchAttachment, search: vi.fn(), isConfigured: () => true }),
}))
vi.mock('@/lib/intake/arrivals', () => ({
  recordArrival: vi.fn().mockResolvedValue({ arrival: { id: 'arrival-1' }, created: true }),
  linkArrivalOutputs: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/supplier-invoices/duplicate-lookup', () => ({ lookupSupplierInvoiceDuplicates: vi.fn() }))
vi.mock('@/lib/supplier-invoices/credit-target', () => ({ resolveInboxCreditTarget: vi.fn() }))
vi.mock('@/lib/operations/inbox-supplier-invoice-proposal', () => ({ proposeSupplierInvoiceForInboxItem: vi.fn() }))

import { uploadDocument } from '@/lib/core/documents/document-service'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { matchSupplierId } from '@/lib/suppliers/match-supplier'
import { linkArrivalOutputs, recordArrival } from '@/lib/intake/arrivals'
import { proposeSupplierInvoiceForInboxItem } from '@/lib/operations/inbox-supplier-invoice-proposal'
import { ingestMailCandidate } from '../ingest'

const COMPANY = 'c0000000-0000-4000-8000-0000000000b1'
const OWNER = '60000000-0000-4000-8000-0000000000b1'
const ITEM = '10000000-0000-4000-8000-0000000000b1'
const DOC = '20000000-0000-4000-8000-0000000000b1'
const SUPPLIER = '30000000-0000-4000-8000-0000000000b1'

/** What the extraction on upload read: an invented receipt. */
const READING = {
  documentKind: 'receipt',
  supplier: { name: 'Påhittad Butik AB' },
  invoice: { invoiceDate: '2026-11-20', currency: 'SEK' },
  totals: { total: 425, vatAmount: 85 },
  lineItems: [{ description: 'Kontorsmaterial', lineTotal: 425 }],
}

function candidate(): MailCandidate {
  return {
    connectionId: 'conn-1',
    mailbox: 'ekonomi@bolaget.example',
    provider: 'gmail',
    messageId: 'msg-1',
    subject: 'Ditt kvitto',
    from: 'no-reply@butik.example',
    receivedAt: '2026-11-20T10:00:00Z',
    attachmentIds: ['att-1'],
    attachmentNames: ['kvitto.pdf'],
    bodyIsReceipt: false,
  }
}

/** The database: no item under the file's key yet, and the row the hunt inserts is the row the sorter reads back. */
function database() {
  let inserted: Record<string, unknown> | null = null
  return createTableMockSupabase({
    invoice_inbox_items: (calls) => {
      const insert = calls.find((c) => c.method === 'insert')
      if (insert) {
        inserted = insert.args[0] as Record<string, unknown>
        return { data: { id: ITEM } }
      }
      if (calls.some((c) => c.method === 'update')) return { data: [{ id: ITEM, document_id: DOC }] }
      if (calls.some((c) => c.method === 'select' && String(c.args[0]).includes('sort_reason'))) {
        return {
          data: {
            id: ITEM,
            kind_hint: null,
            matched_transaction_id: null,
            created_supplier_invoice_id: null,
            created_journal_entry_id: null,
            routed_to_arkiv_at: null,
            bank_match_transaction_id: null,
            bank_match_basis: null,
            bank_match_evidence_level: null,
            bank_match_source_key: null,
            sorted_as: null,
            sort_reason: null,
            sort_confidence: null,
            concerns_supplier_invoice_id: null,
            handled_at: null,
            ...inserted,
          },
        }
      }
      return { data: null }
    },
    document_attachments: (calls) =>
      calls.some((c) => c.method === 'select' && String(c.args[0]).includes('upload_source'))
        ? { data: { upload_source: 'mail_hunt', file_name: 'kvitto.pdf', doc_type: null, admission_state: null } }
        : { data: { extracted_data: READING } },
  })
}

async function hunt() {
  const mock = database()
  const result = await ingestMailCandidate(mock.supabase as unknown as SupabaseClient, COMPANY, OWNER, candidate(), 'butik|425|2026-11-20')
  const events = vi.mocked(appendProcessingHistory).mock.calls.map(([event]) => event)
  return {
    result,
    archived: vi.mocked(uploadDocument).mock.calls.map(([, userId, companyId, file, options]) => ({ userId, companyId, name: file.name, type: file.type, options })),
    // When it was fetched is the run's clock: everything else of the row is compared.
    inserted: mock.payloads('invoice_inbox_items', 'insert').map((row) => {
      const r = row as Record<string, unknown> & { channel_context: Record<string, unknown> }
      return { ...r, channel_context: { ...r.channel_context, fetched_at: typeof r.channel_context.fetched_at } }
    }),
    doorEvents: events
      .filter((e) => e.eventType !== 'DocumentSorted')
      .map((e) => ({ type: e.eventType, aggregateId: e.aggregateId, payload: e.payload, actor: e.actor })),
    arrivals: vi.mocked(recordArrival).mock.calls.map(([, input]) => input),
    arrivalOutputs: vi.mocked(linkArrivalOutputs).mock.calls.map(([, , outputs]) => outputs),
    proposals: vi.mocked(proposeSupplierInvoiceForInboxItem).mock.calls,
    updated: mock.payloads('invoice_inbox_items', 'update'),
    updateFilters: mock.findCalls('invoice_inbox_items', 'eq'),
    sorted: events.filter((e) => e.eventType === 'DocumentSorted'),
  }
}

/** What the hunt files for the receipt, as it filed it before the sorter was called. */
const PINNED = {
  result: { documentId: DOC, inboxItemId: ITEM, fileName: 'kvitto.pdf', mailbox: 'ekonomi@bolaget.example' },
  archived: [{ userId: OWNER, companyId: COMPANY, name: 'kvitto.pdf', type: 'application/pdf', options: { upload_source: 'mail_hunt', dedupeByContent: true } }],
  inserted: [
    {
      company_id: COMPANY,
      user_id: OWNER,
      document_id: DOC,
      source: 'mail_hunt',
      status: 'received',
      email_from: 'no-reply@butik.example',
      email_subject: 'Ditt kvitto',
      email_received_at: '2026-11-20T10:00:00Z',
      extracted_data: READING,
      extraction_skipped: false,
      matched_supplier_id: SUPPLIER,
      channel_context: {
        channel: 'mail_hunt',
        mail_message_id: 'msg-1',
        mail_attachment_id: 'att-1',
        mail_file_key: 'msg-1::att-1',
        mail_mailbox: 'ekonomi@bolaget.example',
        mail_provider: 'gmail',
        mail_subject: 'Ditt kvitto',
        mail_from: 'no-reply@butik.example',
        mail_received_at: '2026-11-20T10:00:00Z',
        fetched_at: 'string',
        receipt_identity: 'butik|425|2026-11-20',
      },
    },
  ],
  doorEvents: [
    {
      type: 'DocumentIngested',
      aggregateId: DOC,
      payload: { channel: 'mail_hunt', document_id: DOC, inbox_item_id: ITEM, mime_type: 'application/pdf', size_bytes: 13 },
      actor: { type: 'system', id: 'receipt-hunt' },
    },
  ],
  arrivalOutputs: [
    [
      { kind: 'document', id: DOC, role: 'attachment', position: 0 },
      { kind: 'inbox_item', id: ITEM, role: 'attachment', position: 0 },
    ],
  ],
  proposals: [],
}

const doorWrites = (run: Awaited<ReturnType<typeof hunt>>) => ({
  result: run.result,
  archived: run.archived,
  inserted: run.inserted,
  doorEvents: run.doorEvents,
  arrivalOutputs: run.arrivalOutputs,
  proposals: run.proposals,
})

beforeEach(() => {
  vi.clearAllMocks()
  resetCompanyFeatureSnapshot()
  for (const name of ['INFLOW_SORTER_COMPANY_IDS', 'ATT_GORA_LIST_COMPANY_IDS', 'BOOKING_SCREEN_COMPANY_IDS', 'ARKIV_COMPANY_IDS']) vi.stubEnv(name, '')
  vi.mocked(uploadDocument).mockResolvedValue({ id: DOC, mime_type: 'application/pdf', deduplicated: false } as never)
  vi.mocked(matchSupplierId).mockResolvedValue(SUPPLIER)
  fetchAttachment.mockResolvedValue({ filename: 'underlag.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.4 fake') })
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('the receipt hunt door, pinned', () => {
  it('files the receipt as it did, and with the switch off sorts nothing', async () => {
    const off = await hunt()
    expect(doorWrites(off)).toEqual(PINNED)
    expect(off.arrivals).toEqual([
      expect.objectContaining({ companyId: COMPANY, source: 'mailbox', sourceRef: 'msg-1', fetchedBy: { type: 'system', label: 'receipt-hunt' } }),
    ])
    expect(off.updated).toEqual([])
    expect(off.sorted).toEqual([])
  })
})

describe('the receipt hunt door with the inflow sorter on', () => {
  it('files exactly what it files with the switch off, and writes only the decision columns besides', async () => {
    setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen'] as const).map((feature_key) => ({ company_id: COMPANY, feature_key })))
    const on = await hunt()
    expect(doorWrites(on)).toEqual(PINNED)

    expect(on.updated).toHaveLength(1)
    expect(Object.keys(on.updated[0] as Record<string, unknown>).sort()).toEqual([
      'concerns_supplier_invoice_id',
      'sort_confidence',
      'sort_reason',
      'sorted_as',
      'sorted_at',
    ])
    expect(on.updated[0]).toMatchObject({ sorted_as: 'inkommande', sort_reason: 'purchase' })
    expect(on.updateFilters).toContainEqual(['company_id', COMPANY])
    expect(on.sorted).toHaveLength(1)
    expect(on.sorted[0]).toMatchObject({ payload: { door: 'mailbox', destination: 'inkommande', reason: 'purchase', inbox_item_id: ITEM } })
  })
})
