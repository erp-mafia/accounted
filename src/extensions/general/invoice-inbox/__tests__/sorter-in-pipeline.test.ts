/**
 * The inflow sorter in the real mail pipeline (fileReceivedMail, then
 * uploadAndExtract), as mail-door-pipeline.test.ts runs it: with the switch on
 * for the company, what the door files (the archived document, the inbox row,
 * the arrival, the history the door writes) is exactly what it files with the
 * switch off, and the one write more is the sorter's decision columns on the
 * item, filtered by company. The archive, the model and the history are
 * mocked; the pipeline runs as in production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'

vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: vi.fn() }))
vi.mock('@/lib/documents/inbox-extraction/mirror-extraction', () => ({ mirrorExtractionToDocument: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-id') }))
// No AI entitlement: the synchronous path, no model call.
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: vi.fn().mockResolvedValue(false) }))
vi.mock('@/lib/rate-limits/inbox', () => ({ checkInboxUploadRateLimit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/operations/inbox-bank-match', () => ({ proposeBankMatchForInboxItem: vi.fn() }))
vi.mock('@/lib/documents/queued-inbox-item', () => ({ adoptQueuedInboxItem: vi.fn().mockResolvedValue(null) }))

import { uploadDocument } from '@/lib/core/documents/document-service'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { RESEND_INBOUND_DOOR } from '@/extensions/general/invoice-inbox/lib/resend-received-mail'
import type { ReceivedMail } from '@/lib/intake/received-mail'

const COMPANY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ITEM = '10000000-0000-4000-8000-000000000009'
const DOC = '20000000-0000-4000-8000-000000000009'

function mail(): ReceivedMail {
  return {
    provider: 'test',
    providerRef: 'msg-9',
    from: 'billing@supplier.example',
    to: ['anna@company.example'],
    subject: 'Påminnelse faktura 1001',
    messageId: '<m9@supplier.example>',
    receivedAt: '2026-12-10T10:00:00Z',
    cc: [],
    replyTo: [],
    headers: null,
    text: 'Se bifogad påminnelse.',
    html: null,
    attachments: [
      {
        id: 'part-1',
        filename: 'paminnelse.pdf',
        contentType: 'application/pdf',
        contentDisposition: 'attachment',
        contentId: null,
        size: 16,
        download: async () => ({
          filename: 'paminnelse.pdf',
          contentType: 'application/pdf',
          buffer: new TextEncoder().encode('%PDF-1.4 reminder').buffer as ArrayBuffer,
        }),
      },
    ],
    original: null,
  }
}

/** The item as the sorter reads it back after the door filed it. */
const SORTER_READ = {
  id: ITEM,
  document_id: DOC,
  source: 'email',
  channel_context: null,
  kind_hint: null,
  extracted_data: { documentKind: 'government_letter', supplier: { name: 'Skatteverket' } },
  matched_supplier_id: null,
  matched_transaction_id: null,
  created_supplier_invoice_id: null,
  created_journal_entry_id: null,
  routed_to_arkiv_at: null,
  bank_match_transaction_id: null,
  bank_match_basis: null,
  bank_match_evidence_level: null,
  bank_match_source_key: null,
  sort_reason: null,
  handled_at: null,
}

function db() {
  return createTableMockSupabase({
    invoice_inbox_items: (calls) => {
      if (calls.some((c) => c.method === 'insert')) {
        return { data: { id: ITEM, status: 'received', matched_supplier_id: null, matched_transaction_id: null } }
      }
      if (calls.some((c) => c.method === 'update')) return { data: [{ id: ITEM }] }
      if (calls.some((c) => c.method === 'select' && String(c.args[0]).includes('sort_reason'))) return { data: SORTER_READ }
      if (calls.some((c) => c.method === 'in' && c.args[0] === 'id')) return { data: [{ id: ITEM, document_id: DOC }] }
      return { data: null }
    },
    document_attachments: { data: { upload_source: 'email', file_name: 'paminnelse.pdf', doc_type: 'decision.skatteverket', admission_state: 'admitted' } },
    company_settings: { data: { is_sandbox: false } },
    arrivals: (calls) => {
      const upsert = calls.find((c) => c.method === 'upsert')
      return upsert ? { data: [{ ...(upsert.args[0] as Record<string, unknown>), id: '40000000-0000-4000-8000-000000000009' }] } : { data: null }
    },
  })
}

async function file() {
  const mock = db()
  await fileReceivedMail(mock.supabase as unknown as SupabaseClient, {
    mail: mail(),
    dedupeKey: 'em_9',
    door: RESEND_INBOUND_DOOR,
    targets: [{ companyId: COMPANY, userId: 'owner-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
  })
  // Let the sorter's history append and any microtask settle.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const events = vi.mocked(appendProcessingHistory).mock.calls.map(([event]) => event)
  return {
    archived: vi.mocked(uploadDocument).mock.calls.map((call) => call[4]),
    // A delivery's correlation id is new each time: everything else of the row is compared.
    inserted: mock.payloads('invoice_inbox_items', 'insert').map((row) => ({ ...(row as Record<string, unknown>), correlation_id: undefined })),
    updated: mock.payloads('invoice_inbox_items', 'update'),
    arrivals: mock.payloads('arrivals', 'upsert').map((row) => ({ ...(row as Record<string, unknown>), id: undefined, received_at: undefined })),
    doorEvents: events.filter((e) => e.eventType !== 'DocumentSorted').map((e) => ({ type: e.eventType, payload: e.payload, actor: e.actor })),
    sorted: events.filter((e) => e.eventType === 'DocumentSorted'),
    updateFilters: mock.findCalls('invoice_inbox_items', 'eq'),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetCompanyFeatureSnapshot()
  for (const name of ['INFLOW_SORTER_COMPANY_IDS', 'ATT_GORA_LIST_COMPANY_IDS', 'BOOKING_SCREEN_COMPANY_IDS']) vi.stubEnv(name, '')
  vi.mocked(uploadDocument).mockResolvedValue({ id: DOC, mime_type: 'application/pdf' } as never)
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('the inflow sorter in the mail pipeline', () => {
  it('files exactly what it files with the switch off, and writes only the decision columns besides', async () => {
    const off = await file()
    expect(off.updated).toEqual([])
    expect(off.sorted).toEqual([])

    vi.clearAllMocks()
    vi.mocked(uploadDocument).mockResolvedValue({ id: DOC, mime_type: 'application/pdf' } as never)
    setCompanyFeatureRows((['inflow_sorter', 'att_gora_list', 'booking_screen'] as const).map((feature_key) => ({ company_id: COMPANY, feature_key })))
    const on = await file()

    expect(on.archived).toEqual(off.archived)
    expect(on.inserted).toEqual(off.inserted)
    expect(on.arrivals).toEqual(off.arrivals)
    expect(on.doorEvents).toEqual(off.doorEvents)

    expect(on.updated).toHaveLength(1)
    expect(Object.keys(on.updated[0] as Record<string, unknown>).sort()).toEqual([
      'concerns_supplier_invoice_id',
      'sort_confidence',
      'sort_reason',
      'sorted_as',
      'sorted_at',
    ])
    expect(on.updated[0]).toMatchObject({ sorted_as: 'task', sort_reason: 'authority_letter' })
    expect(on.updateFilters).toContainEqual(['company_id', COMPANY])
    expect(on.sorted).toHaveLength(1)
    expect(on.sorted[0]).toMatchObject({ payload: { door: 'intake_email', destination: 'task', reason: 'authority_letter', rules_version: 3 } })
  })
})
