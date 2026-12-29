/**
 * What each mail door's rows say, through the real upload pipeline: the
 * document's upload_source, the inbox row's source and channel_context, the
 * actor and channel on DocumentIngested, the actor on the mail's history
 * event and the arrival's source. The archive, the model and the history are
 * mocked; fileReceivedMail and uploadAndExtract run as they do in production.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFStream, PDFString, decodePDFRawStream } from 'pdf-lib'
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

function mail(overrides: Partial<ReceivedMail> = {}): ReceivedMail {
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
    ...overrides,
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

/** The text part a body document embeds, as it was received (catalog EmbeddedFiles name tree). */
async function embeddedOriginalText(buffer: ArrayBuffer): Promise<string | undefined> {
  const pdf = await PDFDocument.load(buffer, { updateMetadata: false })
  const entries = pdf.catalog
    .lookup(PDFName.of('Names'), PDFDict)
    .lookup(PDFName.of('EmbeddedFiles'), PDFDict)
    .lookup(PDFName.of('Names'), PDFArray)
  for (let i = 0; i < entries.size(); i += 2) {
    if ((entries.lookup(i) as PDFString | PDFHexString).decodeText() !== 'original.txt') continue
    const stream = entries.lookup(i + 1, PDFDict).lookup(PDFName.of('EF'), PDFDict).lookup(PDFName.of('F'), PDFStream) as PDFRawStream
    return new TextDecoder().decode(decodePDFRawStream(stream).decode())
  }
  return undefined
}

describe('a mail that holds a character the database refuses', () => {
  const RECEIPT = 'Kvitto order 4711\nTotalt 1 188,00 kr\nBetalt med kort den 20 april 2026'
  const CLEAN = { from: 'Butiken <kvitto@butik.example>', subject: 'Ditt kvitto', messageId: '<m1@butik.example>', text: RECEIPT }

  /** The database as Postgres answers: a row with U+0000 or half a surrogate pair is refused whole. */
  function postgresLikeDb() {
    const stored: Array<Record<string, unknown>> = []
    const mock = createTableMockSupabase({
      invoice_inbox_items: (calls) => {
        const row = calls.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown> | undefined
        if (row) {
          if (/\\u(0000|d[89a-f])/.test(JSON.stringify(row))) return { error: { code: '22P05', message: 'unsupported Unicode escape sequence' } }
          stored.push(row)
          return { data: { id: ITEM, status: 'received', matched_supplier_id: null, matched_transaction_id: null } }
        }
        return { data: calls.some((c) => c.method === 'is') ? [] : null }
      },
      company_settings: { data: { is_sandbox: false } },
    })
    return { client: mock.supabase as unknown as SupabaseClient, stored }
  }

  async function fileFromMailbox(received: ReceivedMail, door: ReceivedMailDoor = MAILBOX_DOOR) {
    const { client, stored } = postgresLikeDb()
    const result = await fileReceivedMail(client, {
      mail: received,
      dedupeKey: 'msg-1',
      door,
      targets: [{ companyId: COMPANY, userId: 'owner-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
    })
    return { result, stored }
  }

  it.each([
    ['its text', { text: `${RECEIPT}\u0000` }],
    ['its subject', { subject: 'Ditt\u0000 kvitto' }],
    ['its sender', { from: 'Butiken\u0000 <kvitto@butik.example>' }],
    ['its Message-ID', { messageId: '<m1\u0000@butik.example>' }],
  ])('files the receipt when a NUL is in %s', async (_field, held) => {
    const { result, stored } = await fileFromMailbox(mail({ ...CLEAN, attachments: [], ...held }))

    expect(result).toMatchObject({ filings: [{ processed: 1, reason: 'email_body', inbox_item_id: ITEM }] })
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      status: 'received',
      document_id: DOC,
      email_from: CLEAN.from,
      email_subject: CLEAN.subject,
      email_body_text: CLEAN.text,
      raw_email_payload: { messageId: CLEAN.messageId },
    })
  })

  it('archives the mail as it came: the document embeds the text with every character the sender wrote', async () => {
    const received = `${RECEIPT}\u0000\u0007`
    await fileFromMailbox(mail({ ...CLEAN, attachments: [], text: received }))

    const [, , , document] = vi.mocked(uploadDocument).mock.calls[0]
    expect(await embeddedOriginalText(document.buffer)).toBe(received)
  })

  it('files an attachment under its name without the character', async () => {
    const [invoice] = mail().attachments
    const { stored } = await fileFromMailbox(
      mail({ attachments: [{ ...invoice, download: async () => ({ ...(await invoice.download()), filename: 'fak\u0000tura.pdf' }) }] }),
    )

    expect(vi.mocked(uploadDocument).mock.calls[0][3].name).toBe('faktura.pdf')
    expect(stored).toMatchObject([{ status: 'received', resend_attachment_id: 'part-1' }])
  })

  it('leaves the row of a file it refuses, also when its type and the text beside it hold it', async () => {
    const [part] = mail().attachments
    const { stored } = await fileFromMailbox(
      mail({ text: 'Se bilagan\u0000', attachments: [{ ...part, download: async () => ({ buffer: new TextEncoder().encode('PK\x03\x04 kvitton').buffer as ArrayBuffer, filename: 'kvitton.zip', contentType: 'application/\u0000zip' }) }] }),
    )

    expect(stored).toMatchObject([
      { status: 'error', resend_attachment_id: 'part-1', error_message: 'Avvisad: filtypen application/zip stöds inte', email_body_text: 'Se bilagan' },
    ])
  })

  // A person's uploaded mail: out of their own mailbox such a mail leaves no row at all.
  it('leaves the row of a mail with nothing to file, also when its sender, subject and Message-ID hold it', async () => {
    const { result, stored } = await fileFromMailbox(
      mail({ attachments: [], text: null, from: 'Butiken\u0000 <kvitto@butik.example>', subject: 'Ditt\u0000 kvitto', messageId: '<m1\u0000@butik.example>' }),
      UPLOAD_DOOR,
    )

    expect(result).toMatchObject({ filings: [{ processed: 0, reason: 'no_attachments' }] })
    expect(stored).toMatchObject([
      { status: 'error', email_from: CLEAN.from, email_subject: CLEAN.subject, raw_email_payload: { messageId: CLEAN.messageId } },
    ])
  })

  it('files the parts of a forwarded mail whose own sender and subject hold it', async () => {
    const eml = [
      'From: =?utf-8?B?QnV0aWtlbgA=?= <kvitto@butik.example>',
      'Subject: =?utf-8?B?RXIAIGZha3R1cmE=?=',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="OUTER"',
      '',
      '--OUTER',
      'Content-Type: application/pdf; name="inner.pdf"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="inner.pdf"',
      '',
      Buffer.from('%PDF-1.4 inner').toString('base64'),
      '--OUTER--',
      '',
    ].join('\r\n')
    const [part] = mail().attachments
    const { stored } = await fileFromMailbox(
      mail({
        attachments: [
          {
            ...part,
            filename: 'kvitto.eml',
            contentType: 'message/rfc822',
            download: async () => ({ filename: 'kvitto.eml', contentType: 'message/rfc822', buffer: new TextEncoder().encode(eml).buffer as ArrayBuffer }),
          },
        ],
      }),
    )

    expect(stored).toMatchObject([{ status: 'received', resend_attachment_id: 'part-1#0', email_subject: 'Er faktura' }])
    expect(stored[0].email_from).toContain('kvitto@butik.example')
  })
})
