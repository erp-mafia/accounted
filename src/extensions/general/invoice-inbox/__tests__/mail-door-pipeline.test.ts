/**
 * What each mail door's rows say, through the real upload pipeline: the
 * document's upload_source, the inbox row's source and channel_context, the
 * actor and channel on DocumentIngested, the actor on the mail's history
 * event and the arrival's source. The archive, the model and the history are
 * mocked; fileReceivedMail and uploadAndExtract run as they do in production.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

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
import type { ReceivedMail, ReceivedMailDoor } from '@/lib/intake/received-mail'

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ITEM = '10000000-0000-4000-8000-000000000001'
const DOC = '20000000-0000-4000-8000-000000000001'

const MAILBOX_DOOR: ReceivedMailDoor = {
  arrivalSource: 'mailbox',
  fetchedBy: { type: 'cron', label: 'mailbox-reader' },
  historyActor: { type: 'system', id: 'mailbox-reader' },
}
const UPLOAD_DOOR: ReceivedMailDoor = {
  arrivalSource: 'upload',
  fetchedBy: { type: 'user', user_id: 'person-1' },
  historyActor: { type: 'user', id: 'person-1' },
}

function mail(): ReceivedMail {
  return {
    provider: 'test',
    providerRef: 'msg-1',
    from: 'billing@supplier.example',
    to: ['anna@company.example'],
    subject: 'Faktura 1001',
    messageId: '<m1@supplier.example>',
    receivedAt: '2026-04-20T10:00:00Z',
    cc: [],
    replyTo: [],
    headers: null,
    text: 'Se bifogad faktura.',
    html: null,
    attachments: [
      {
        id: 'part-1',
        filename: 'faktura.pdf',
        contentType: 'application/pdf',
        contentDisposition: 'attachment',
        contentId: null,
        size: 16,
        download: async () => ({
          filename: 'faktura.pdf',
          contentType: 'application/pdf',
          buffer: new TextEncoder().encode('%PDF-1.4 faktura').buffer as ArrayBuffer,
        }),
      },
    ],
    original: null,
  }
}

function db() {
  return createTableMockSupabase({
    invoice_inbox_items: (calls) => {
      if (calls.some((c) => c.method === 'insert')) {
        return { data: { id: ITEM, status: 'received', matched_supplier_id: null, matched_transaction_id: null } }
      }
      if (calls.some((c) => c.method === 'in' && c.args[0] === 'id')) return { data: [{ id: ITEM, document_id: DOC }] }
      return { data: null }
    },
    company_settings: { data: { is_sandbox: false } },
    arrivals: (calls) => {
      const upsert = calls.find((c) => c.method === 'upsert')
      return upsert ? { data: [{ ...(upsert.args[0] as Record<string, unknown>), id: '40000000-0000-4000-8000-000000000001' }] } : { data: null }
    },
  })
}

async function file(door: ReceivedMailDoor, dedupeKey: string, userId: string) {
  const mock = db()
  await fileReceivedMail(mock.supabase as unknown as SupabaseClient, {
    mail: mail(),
    dedupeKey,
    door,
    targets: [{ companyId: COMPANY, userId, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
  })
  const events = vi.mocked(appendProcessingHistory).mock.calls.map(([event]) => event)
  return {
    archived: vi.mocked(uploadDocument).mock.calls[0][4],
    row: mock.payloads('invoice_inbox_items', 'insert')[0] as Record<string, unknown>,
    ingested: events.find((e) => e.eventType === 'DocumentIngested')!,
    received: events.find((e) => e.eventType === 'InboundMailReceived')!,
    arrival: mock.payloads('arrivals', 'upsert')[0] as Record<string, unknown>,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(uploadDocument).mockResolvedValue({ id: DOC, mime_type: 'application/pdf' } as never)
})

describe('a mail door through the real pipeline', () => {
  it('the intake address writes what it always wrote', async () => {
    const { archived, row, ingested, received, arrival } = await file(RESEND_INBOUND_DOOR, 'em_1', 'owner-1')

    expect(archived).toMatchObject({ upload_source: 'email' })
    expect(row).toMatchObject({ source: 'email', channel_context: null, resend_email_id: 'em_1', resend_attachment_id: 'part-1', user_id: 'owner-1' })
    expect(ingested).toMatchObject({ actor: { type: 'system', id: 'resend-inbound' }, payload: { channel: 'email' } })
    expect(received).toMatchObject({ actor: { type: 'system', id: 'resend-inbound' } })
    expect(arrival).toMatchObject({ source: 'intake_email', source_ref: 'em_1' })
  })

  it('a connected mailbox writes mailbox everywhere', async () => {
    const { archived, row, ingested, received, arrival } = await file(MAILBOX_DOOR, 'msg-1', 'owner-1')

    expect(archived).toMatchObject({ upload_source: 'mail_hunt' })
    expect(row).toMatchObject({
      source: 'mail_hunt',
      channel_context: { intake_source: 'mailbox' },
      resend_email_id: 'mailbox:msg-1',
      resend_attachment_id: 'part-1',
      user_id: 'owner-1',
    })
    expect(ingested).toMatchObject({ actor: { type: 'system', id: 'mailbox-reader' }, payload: { channel: 'mail_hunt' } })
    expect(received).toMatchObject({ actor: { type: 'system', id: 'mailbox-reader' } })
    // The arrival keeps the message id as the receipt hunt records it: one arrival per message.
    expect(arrival).toMatchObject({ source: 'mailbox', source_ref: 'msg-1', fetched_by: { type: 'cron', label: 'mailbox-reader' } })
  })

  it("a person's uploaded mail writes the upload door and the person", async () => {
    const { archived, row, ingested, received, arrival } = await file(UPLOAD_DOOR, 'abc', 'person-1')

    expect(archived).toMatchObject({ upload_source: 'file_upload' })
    expect(row).toMatchObject({ source: 'upload', channel_context: { intake_source: 'upload' }, resend_email_id: 'upload:abc', user_id: 'person-1' })
    expect(ingested).toMatchObject({ actor: { type: 'user', id: 'person-1' }, payload: { channel: 'upload' } })
    expect(received).toMatchObject({ actor: { type: 'user', id: 'person-1' } })
    expect(arrival).toMatchObject({ source: 'upload', source_ref: 'abc', fetched_by: { type: 'user', user_id: 'person-1' } })
  })
})
