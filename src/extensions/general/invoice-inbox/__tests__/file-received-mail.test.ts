/**
 * fileReceivedMail called the way a mail door other than the intake address
 * calls it: a ReceivedMail built by hand, no inbox address, no Resend. The
 * webhook's own behaviour is pinned in inbound-mail-characterisation.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', async () => {
  const actual = await vi.importActual<typeof import('@/extensions/general/invoice-inbox/lib/upload-and-extract')>(
    '@/extensions/general/invoice-inbox/lib/upload-and-extract',
  )
  return { ...actual, uploadAndExtract: vi.fn() }
})
vi.mock('@/lib/rate-limits/inbox', () => ({ checkInboxUploadRateLimit: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-id') }))
vi.mock('@/lib/import/sie-mail-proposal', () => ({ proposeMailedSIEFile: vi.fn() }))

import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import {
  FILE_RECEIVED_MAIL_SERVICE,
  type FileReceivedMailInput,
  type ReceivedMail,
  type ReceivedMailAttachment,
  type ReceivedMailDoor,
} from '@/lib/intake/received-mail'

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ITEM = '10000000-0000-4000-8000-000000000001'
const DOC = '20000000-0000-4000-8000-000000000001'
const EXISTING_ITEM = '10000000-0000-4000-8000-000000000009'
const KEY = 'mailbox:msg-1'

const DOOR: ReceivedMailDoor = {
  arrivalSource: 'mailbox',
  fetchedBy: { type: 'cron', label: 'mailbox-reader' },
  historyActorId: 'mailbox-reader',
}

const RECEIPT_TEXT =
  'Kvitto order 4711\nPremium, 12 manader 1 188,00 kr\nMoms 25% 237,60 kr\nTotalt 1 188,00 kr\n' +
  'Betalt med kort som slutar pa 1234 den 20 april 2026\nLeverantoren AB, Gatan 1, 111 11 Stockholm'

function part(overrides: Partial<ReceivedMailAttachment> & Pick<ReceivedMailAttachment, 'id'>): ReceivedMailAttachment {
  return {
    filename: 'faktura.pdf',
    contentType: 'application/pdf',
    contentDisposition: 'attachment',
    contentId: null,
    size: 4_000,
    download: vi.fn(async () => ({
      filename: overrides.filename ?? 'faktura.pdf',
      contentType: overrides.contentType ?? 'application/pdf',
      buffer: new TextEncoder().encode('%PDF-1.4 faktura').buffer as ArrayBuffer,
    })),
    ...overrides,
  }
}

function mail(overrides: Partial<ReceivedMail> = {}): ReceivedMail {
  return {
    provider: 'gmail',
    providerRef: 'msg-1',
    from: 'billing@supplier.example',
    to: ['anna@company.example'],
    subject: 'Faktura 1001',
    messageId: '<m1@supplier.example>',
    receivedAt: '2026-04-20T10:00:00Z',
    cc: [],
    replyTo: [],
    headers: { Subject: 'Faktura 1001' },
    text: 'Se bifogad faktura.',
    html: null,
    attachments: [part({ id: 'part-1' })],
    original: vi.fn(async () => ({ bytes: new TextEncoder().encode('From: x').buffer as ArrayBuffer, filename: 'msg-1.eml', mime: 'message/rfc822' })),
    ...overrides,
  }
}

function input(overrides: Partial<FileReceivedMailInput> = {}): FileReceivedMailInput {
  return {
    mail: mail(),
    dedupeKey: KEY,
    door: DOOR,
    targets: [
      { companyId: COMPANY, userId: 'owner-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false },
    ],
    ...overrides,
  }
}

/** Nothing filed under the key yet, unless an existing row is given. */
function db(existing: { attachmentId?: string; body?: boolean; arrival?: boolean } = {}) {
  const items: TableMockResolver = (calls) => {
    if (calls.some((c) => c.method === 'in' && c.args[0] === 'id')) return { data: [{ id: ITEM, document_id: DOC }] }
    if (calls.some((c) => c.method === 'is')) return { data: existing.body ? [{ id: EXISTING_ITEM }] : [] }
    const attachment = calls.find((c) => c.method === 'eq' && c.args[0] === 'resend_attachment_id')?.args[1]
    if (attachment && attachment === existing.attachmentId) return { data: { id: EXISTING_ITEM, status: 'pending', raw_email_payload: null } }
    return { data: null }
  }
  const arrivals: TableMockResolver = (calls) => {
    const upsert = calls.find((c) => c.method === 'upsert')
    if (upsert) return { data: [{ ...(upsert.args[0] as Record<string, unknown>), created_at: '2026-04-20T10:00:05Z' }] }
    return { data: existing.arrival ? { id: '40000000-0000-4000-8000-000000000001', company_id: COMPANY } : null }
  }
  const mock = createTableMockSupabase({ invoice_inbox_items: items, arrivals, arrival_outputs: { data: null } })
  const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
  Object.assign(mock.supabase, { storage: { from: vi.fn(() => ({ upload })) } })
  return { ...mock, upload, client: mock.supabase as unknown as SupabaseClient }
}

function historyEvents(type: string) {
  return vi
    .mocked(appendProcessingHistory)
    .mock.calls.map(([event]) => event)
    .filter((event) => event.eventType === type)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: true })
  vi.mocked(uploadAndExtract).mockResolvedValue({ inbox_item_id: ITEM, document_id: DOC } as never)
})

describe('fileReceivedMail', () => {
  it('is the invoice-inbox service every mail door reaches through the registry', () => {
    expect(invoiceInboxExtension.services?.[FILE_RECEIVED_MAIL_SERVICE]).toBe(fileReceivedMail)
  })

  it("files a mailbox's mail under the door's dedupe key, history actor and arrival source", async () => {
    const { client, findCalls, payloads } = db()
    const result = await fileReceivedMail(client, input())

    expect(result).toEqual({
      handedBack: false,
      filings: [{ companyId: COMPANY, processed: 1, results: [{ attachment_id: 'part-1', inbox_item_id: ITEM }], attachments: [{ id: 'part-1', outcome: 'filed', inbox_item_id: ITEM }] }],
    })
    // The dedupe key is what the redelivery check reads, in the existing columns.
    expect(findCalls('invoice_inbox_items', 'eq')).toEqual(
      expect.arrayContaining([['resend_email_id', KEY], ['resend_attachment_id', 'part-1']]),
    )
    const [, userId, companyId, file, source, emailMeta] = vi.mocked(uploadAndExtract).mock.calls[0]
    expect([userId, companyId, file.name, source]).toEqual(['owner-1', COMPANY, 'faktura.pdf', 'email'])
    expect(emailMeta).toEqual({
      from: 'billing@supplier.example',
      subject: 'Faktura 1001',
      receivedAt: '2026-04-20T10:00:00Z',
      messageId: '<m1@supplier.example>',
      bodyText: 'Se bifogad faktura.',
      resendEmailId: KEY,
      resendAttachmentId: 'part-1',
      kindHint: null,
    })

    const [received] = historyEvents('InboundMailReceived')
    expect(received).toMatchObject({
      companyId: COMPANY,
      correlationId: KEY,
      aggregateId: KEY,
      actor: { type: 'system', id: 'mailbox-reader' },
      payload: { inbox_id: null, tags: [], outcome: 'attachments', attachment_count: 1 },
    })

    const [arrival] = payloads('arrivals', 'upsert') as Array<Record<string, unknown>>
    expect(arrival).toMatchObject({
      company_id: COMPANY,
      source: 'mailbox',
      source_ref: KEY,
      sender: { from: 'billing@supplier.example', to: ['anna@company.example'], cc: [], reply_to: [] },
      subject: 'Faktura 1001',
      fetched_by: { type: 'cron', label: 'mailbox-reader' },
      original_mime: 'message/rfc822',
    })
    expect(arrival.source_meta).toMatchObject({ message_id: '<m1@supplier.example>', inbox_id: null, tags: [], headers: { subject: 'Faktura 1001' } })
    expect(arrival.source_meta).not.toHaveProperty('original_missing')
  })

  it('files the body when it is the receipt and reads the embedded images from html itself when no cid form is given', async () => {
    const logo = part({ id: 'logo', filename: 'logo.png', contentType: 'image/png', contentId: '<logo@supplier>', size: 2_000 })
    const { client } = db()
    const result = await fileReceivedMail(
      client,
      input({
        mail: mail({
          subject: 'Ditt kvitto',
          text: RECEIPT_TEXT,
          html: `<p>${RECEIPT_TEXT.replace(/\n/g, '<br>')}</p><img src="cid:logo@supplier">`,
          attachments: [logo],
        }),
      }),
    )

    expect(result).toMatchObject({
      handedBack: false,
      filings: [{ processed: 1, reason: 'email_body', inbox_item_id: ITEM, attachments: [{ id: 'logo', outcome: 'ignored', reason: 'signature_image' }] }],
    })
    expect(logo.download).not.toHaveBeenCalled()
    const [, , , file, , emailMeta] = vi.mocked(uploadAndExtract).mock.calls[0]
    expect(file).toMatchObject({ name: 'mail-Ditt_kvitto.pdf', type: 'application/pdf' })
    expect(emailMeta).toMatchObject({ resendEmailId: KEY })
    expect(emailMeta).not.toHaveProperty('resendAttachmentId')
  })

  it('files nothing twice when the same mail comes again, and leaves the original alone', async () => {
    const delivered = mail()
    const { client, payloads } = db({ attachmentId: 'part-1', arrival: true })
    const result = await fileReceivedMail(client, input({ mail: delivered }))

    expect(result).toMatchObject({
      filings: [{ processed: 1, results: [{ attachment_id: 'part-1', inbox_item_id: EXISTING_ITEM, duplicate: true }] }],
    })
    expect(delivered.attachments[0].download).not.toHaveBeenCalled()
    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(delivered.original).not.toHaveBeenCalled()
    expect(payloads('arrivals', 'upsert')).toEqual([])
  })

  it('hands the mail back over the minute quota when the door can deliver it again', async () => {
    vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: false, scope: 'minute', retryAfterSec: 42 })
    const { client, tables } = db()
    const mayHandBack = vi.fn(() => true)

    expect(await fileReceivedMail(client, input({ mayHandBack }))).toEqual({ handedBack: true, retryAfterSec: 42 })
    expect(mayHandBack).toHaveBeenCalledTimes(1)
    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(appendProcessingHistory).not.toHaveBeenCalled()
    expect(tables()).toEqual([])
  })

  it('drops and records the mail over the quota when the door cannot', async () => {
    vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: false, scope: 'minute', retryAfterSec: 42 })
    const { client, tables } = db()

    expect(await fileReceivedMail(client, input())).toEqual({
      handedBack: false,
      filings: [{ companyId: COMPANY, processed: 0, reason: 'rate_limited', attachments: [] }],
    })
    expect(historyEvents('RateLimitedDropped')[0]).toMatchObject({ payload: { scope: 'minute', retry_after_sec: 42, attachment_count: 1 } })
    expect(historyEvents('InboundMailReceived')[0]).toMatchObject({ payload: { outcome: 'rate_limited' } })
    // Nothing entered: no arrival either.
    expect(tables()).toEqual([])
  })

  it('records the arrival under the record view when the door gives one, without an original when it has none', async () => {
    const { client, payloads } = db()
    await fileReceivedMail(
      client,
      input({
        mail: mail({
          original: null,
          record: {
            from: 'Billing <billing@supplier.example>',
            to: ['anna@company.example', 'bokforing@company.example'],
            subject: 'Faktura 1001 (record)',
            messageId: '<record@supplier.example>',
            receivedAt: '2026-04-20T10:00:01Z',
          },
        }),
      }),
    )
    const [arrival] = payloads('arrivals', 'upsert') as Array<Record<string, unknown>>
    expect(arrival).toMatchObject({
      sender: { from: 'Billing <billing@supplier.example>', to: ['anna@company.example', 'bokforing@company.example'] },
      subject: 'Faktura 1001 (record)',
      received_at: '2026-04-20T10:00:01.000Z',
      original_path: null,
    })
    expect(arrival.source_meta).toMatchObject({ message_id: '<record@supplier.example>', original_missing: 'no_raw_from_provider' })
    // The documents are filed under the fields the door named first.
    expect(vi.mocked(uploadAndExtract).mock.calls[0][5]).toMatchObject({ subject: 'Faktura 1001', messageId: '<m1@supplier.example>' })
  })
})
