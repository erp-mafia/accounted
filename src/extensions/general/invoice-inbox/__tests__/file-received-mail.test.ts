/**
 * fileReceivedMail called the way a mail door other than the intake address
 * calls it: a ReceivedMail built by hand, no inbox address, no Resend. The
 * webhook's own behaviour is pinned in inbound-mail-characterisation.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
vi.mock('@/extensions/general/invoice-inbox/lib/fetch-linked-document', () => ({ fetchLinkedDocument: vi.fn() }))
// The real rendering, which one test makes fail.
vi.mock('@/extensions/general/invoice-inbox/lib/email-body-underlag', async () => {
  const actual = await vi.importActual<typeof import('@/extensions/general/invoice-inbox/lib/email-body-underlag')>(
    '@/extensions/general/invoice-inbox/lib/email-body-underlag',
  )
  return { ...actual, renderEmailBodyUnderlag: vi.fn(actual.renderEmailBodyUnderlag) }
})

import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { fetchLinkedDocument } from '@/extensions/general/invoice-inbox/lib/fetch-linked-document'
import { renderEmailBodyUnderlag } from '@/extensions/general/invoice-inbox/lib/email-body-underlag'
import { isOutage } from '@/lib/errors/outage'
import {
  FILE_RECEIVED_MAIL_SERVICE,
  receivedMailHistoryId,
  type FileReceivedMailInput,
  type ReceivedMail,
  type ReceivedMailAttachment,
  type ReceivedMailDoor,
} from '@/lib/intake/received-mail'

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ITEM = '10000000-0000-4000-8000-000000000001'
const DOC = '20000000-0000-4000-8000-000000000001'
const EXISTING_ITEM = '10000000-0000-4000-8000-000000000009'
/** The mailbox's own id of the mail, and its key where doors share a column. */
const MESSAGE_ID = 'msg-1'
const KEY = 'mailbox:msg-1'
/** The uuid its history events carry: processing_history takes no other id. */
const HISTORY_ID = receivedMailHistoryId(KEY)

const RESEND_DOOR: ReceivedMailDoor = {
  arrivalSource: 'intake_email',
  fetchedBy: { type: 'webhook', label: 'resend-inbound' },
  historyActor: { type: 'system', id: 'resend-inbound' },
}

const DOOR: ReceivedMailDoor = {
  arrivalSource: 'mailbox',
  fetchedBy: { type: 'cron', label: 'mailbox-reader' },
  historyActor: { type: 'system', id: 'mailbox-reader' },
}

const RECEIPT_TEXT =
  'Kvitto order 4711\nPremium, 12 manader 1 188,00 kr\nMoms 25% 237,60 kr\nTotalt 1 188,00 kr\n' +
  'Betalt med kort som slutar pa 1234 den 20 april 2026\nLeverantoren AB, Gatan 1, 111 11 Stockholm'

/** What a part that is no PDF holds: the bytes, not the type, say that a part is one. */
const OTHER_CONTENT: Record<string, string> = {
  'application/zip': 'PK\x03\x04 kvitton',
  'text/vnd.google.email-reaction+json': '{"emoji":"ok","version":1}',
}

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
      buffer: new TextEncoder().encode(OTHER_CONTENT[overrides.contentType ?? ''] ?? '%PDF-1.4 faktura').buffer as ArrayBuffer,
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
    dedupeKey: MESSAGE_ID,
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
    const [, userId, companyId, file, source, emailMeta, matched, options] = vi.mocked(uploadAndExtract).mock.calls[0]
    // The mailbox door's own spelling: inbox source and upload_source
    // mail_hunt, the door in channel_context, its actor on DocumentIngested.
    expect([userId, companyId, file.name, source, matched]).toEqual(['owner-1', COMPANY, 'faktura.pdf', 'mail_hunt', null])
    expect(options).toEqual({ channelContext: { intake_source: 'mailbox' }, actorId: 'mailbox-reader' })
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
      correlationId: HISTORY_ID,
      aggregateId: HISTORY_ID,
      actor: { type: 'system', id: 'mailbox-reader' },
      payload: { inbox_id: null, tags: [], outcome: 'attachments', attachment_count: 1, door: 'mailbox', mail_key: KEY },
    })

    const [arrival] = payloads('arrivals', 'upsert') as Array<Record<string, unknown>>
    expect(arrival).toMatchObject({
      company_id: COMPANY,
      source: 'mailbox',
      // The arrival keeps the mailbox's own id: its source names the door.
      source_ref: MESSAGE_ID,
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
      filings: [{ companyId: COMPANY, processed: 0, reason: 'rate_limited', retryAfterSec: 42, attachments: [] }],
    })
    expect(historyEvents('RateLimitedDropped')[0]).toMatchObject({ payload: { scope: 'minute', retry_after_sec: 42, attachment_count: 1 } })
    expect(historyEvents('InboundMailReceived')[0]).toMatchObject({ payload: { outcome: 'rate_limited' } })
    // Nothing entered: no arrival either.
    expect(tables()).toEqual([])
  })

  describe('when storage or the database does not answer while the mail is filed', () => {
    const away = () =>
      new Error('Failed to upload document: Too many connections issued to the database', {
        cause: Object.assign(new Error('Too many connections issued to the database'), { status: 429, statusCode: '429' }),
      })
    const twoParts = () => mail({ attachments: [part({ id: 'part-1' }), part({ id: 'part-2', filename: 'kvitto.pdf' })] })
    const filedNames = () => vi.mocked(uploadAndExtract).mock.calls.map((call) => call[3].name)

    it('files the rest, leaves no error row and fails, so that the mail comes again and brings what is missing', async () => {
      vi.mocked(uploadAndExtract).mockRejectedValueOnce(away())
      const { client, payloads } = db()

      await expect(fileReceivedMail(client, input({ mail: twoParts(), mayHandBack: () => true }))).rejects.toThrow('Too many connections')
      expect(filedNames()).toEqual(['faktura.pdf', 'kvitto.pdf'])
      expect(payloads('invoice_inbox_items', 'insert')).toEqual([])
      expect(historyEvents('InboundMailReceived')).toEqual([])

      vi.mocked(uploadAndExtract).mockClear()
      const again = await fileReceivedMail(db({ attachmentId: 'part-2' }).client, input({ mail: twoParts(), mayHandBack: () => true }))
      expect(again).toMatchObject({
        filings: [{ results: [{ attachment_id: 'part-1', inbox_item_id: ITEM }, { attachment_id: 'part-2', inbox_item_id: EXISTING_ITEM, duplicate: true }] }],
      })
      expect(filedNames()).toEqual(['faktura.pdf'])
    })

    it('does not file the text in the place of a file that met it', async () => {
      vi.mocked(uploadAndExtract).mockRejectedValueOnce(away())
      const zip = part({ id: 'zip-1', filename: 'kvitton.zip', contentType: 'application/zip' })
      const received = mail({ subject: 'Ditt kvitto', text: RECEIPT_TEXT, attachments: [zip, part({ id: 'part-1' })] })

      await expect(fileReceivedMail(db().client, input({ mail: received, mayHandBack: () => true }))).rejects.toThrow('Too many connections')
      expect(filedNames()).toEqual(['faktura.pdf'])
    })

    it.each([
      ['an outage the door cannot come back after', away, false],
      ['a failure of its own, whatever the door can', () => new Error('Bilagan kunde inte läsas'), true],
    ])('leaves an error row for %s', async (_case, failure, mayHandBack) => {
      vi.mocked(uploadAndExtract).mockRejectedValue(failure())
      const { client, payloads } = db()

      const result = await fileReceivedMail(client, input({ mayHandBack: () => mayHandBack }))

      expect(result).toMatchObject({ handedBack: false, filings: [{ results: [{ attachment_id: 'part-1', error: failure().message }] }] })
      expect(payloads('invoice_inbox_items', 'insert')).toEqual([expect.objectContaining({ status: 'error', resend_attachment_id: 'part-1' })])
    })

    it('says that the database was away when the body cannot be looked up, so the reader waits before its next try', async () => {
      const mock = createTableMockSupabase({ invoice_inbox_items: { error: { message: 'TypeError: fetch failed' } } })
      const received = mail({ subject: 'Ditt kvitto', text: RECEIPT_TEXT, attachments: [] })
      const failure = await fileReceivedMail(mock.supabase as never, input({ mail: received })).catch((error: unknown) => error)
      expect(isOutage(failure)).toBe(true)
    })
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

describe('fileReceivedMail as a mailbox door: every written value says mailbox', () => {
  const MAILBOX_ROW = { source: 'mail_hunt', channel_context: { intake_source: 'mailbox' } }
  const MAILBOX_PIPELINE = { channelContext: { intake_source: 'mailbox' }, actorId: 'mailbox-reader' }

  function forwardedEml(): ArrayBuffer {
    const eml = [
      'From: Leverantoren <no-reply@leverantor.example>',
      'Subject: Er faktura 2002',
      'Message-ID: <inner-1@leverantor.example>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="OUTER"',
      '',
      '--OUTER',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Se bifogad faktura',
      '--OUTER',
      'Content-Type: application/pdf; name="inner.pdf"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="inner.pdf"',
      '',
      Buffer.from('%PDF-1.4 inner').toString('base64'),
      '--OUTER--',
      '',
    ].join('\r\n')
    return new TextEncoder().encode(eml).buffer as ArrayBuffer
  }

  it('leaves no row for a mail with nothing to file, and its history says so as the mailbox', async () => {
    const { client, payloads } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ text: null, attachments: [] }) }))

    expect(result).toMatchObject({ handedBack: false, filings: [{ processed: 0, reason: 'no_attachments' }] })
    expect(payloads('invoice_inbox_items', 'insert')).toEqual([])
    expect(historyEvents('InboundMailReceived')[0]).toMatchObject({
      actor: { type: 'system', id: 'mailbox-reader' },
      payload: { outcome: 'no_attachments', inbox_item_id: null, door: 'mailbox', mail_key: KEY },
    })
  })

  it.each([
    ['a Gmail reaction', 'text/vnd.google.email-reaction+json', 'reaction.json'],
    ['a calendar invite', 'text/calendar', 'invite.ics'],
    ['an AMP rendering of the mail', 'text/x-amp-html', 'amp.html'],
  ])('leaves no row for a mail that carries only %s', async (_what, contentType, filename) => {
    const machinery = part({ id: 'part-1', filename, contentType })
    const { client, payloads } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ text: 'Okej!', attachments: [machinery] }) }))

    expect(result).toMatchObject({
      filings: [{ processed: 0, reason: 'no_attachments', attachments: [{ id: 'part-1', outcome: 'ignored', reason: 'mail_part', mime: contentType }] }],
    })
    expect(payloads('invoice_inbox_items', 'insert')).toEqual([])
    expect(machinery.download).not.toHaveBeenCalled()
    expect(uploadAndExtract).not.toHaveBeenCalled()
  })

  it('leaves no row for a mail of signature images and a mail-client note', async () => {
    const logo = part({ id: 'logo', filename: 'logo.png', contentType: 'image/png', contentDisposition: 'inline', contentId: '<logo@sender>', size: 2_000 })
    const { client, payloads } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ text: 'Skickat från min iPhone', attachments: [logo] }) }))

    expect(result).toMatchObject({ filings: [{ processed: 0, reason: 'no_attachments', attachments: [{ id: 'logo', outcome: 'ignored', reason: 'signature_image' }] }] })
    expect(payloads('invoice_inbox_items', 'insert')).toEqual([])
  })

  it('files the body of a booking whose only part is its calendar invite, and leaves no row for the invite', async () => {
    const invite = part({ id: 'part-1', filename: 'bokning.ics', contentType: 'text/calendar' })
    const { client, payloads } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ subject: 'Bokningsbekräftelse', text: RECEIPT_TEXT, attachments: [invite] }) }))

    expect(result).toMatchObject({ filings: [{ processed: 1, reason: 'email_body', inbox_item_id: ITEM }] })
    expect(payloads('invoice_inbox_items', 'insert')).toEqual([])
    expect(uploadAndExtract).toHaveBeenCalledTimes(1)
  })

  it('keeps the mail\'s own row when its body is the receipt and fails to render beside a calendar invite', async () => {
    vi.mocked(renderEmailBodyUnderlag).mockRejectedValueOnce(new Error('render failed'))
    const invite = part({ id: 'part-1', filename: 'bokning.ics', contentType: 'text/calendar' })
    const { client, payloads } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ subject: 'Bokningsbekräftelse', text: RECEIPT_TEXT, attachments: [invite] }) }))

    expect(result).toMatchObject({ filings: [{ processed: 0, reason: 'no_attachments' }] })
    expect(payloads('invoice_inbox_items', 'insert')).toMatchObject([
      { ...MAILBOX_ROW, status: 'error', email_body_text: RECEIPT_TEXT, error_message: 'Email had no attachments' },
    ])
    expect(payloads('invoice_inbox_items', 'insert')[0]).not.toHaveProperty('resend_attachment_id')
  })

  it('keeps the mail\'s own row when its body fails to render and it carries nothing else', async () => {
    vi.mocked(renderEmailBodyUnderlag).mockRejectedValueOnce(new Error('render failed'))
    const { client, payloads } = db()
    await fileReceivedMail(client, input({ mail: mail({ subject: 'Ditt kvitto', text: RECEIPT_TEXT, attachments: [] }) }))

    expect(payloads('invoice_inbox_items', 'insert')).toMatchObject([{ ...MAILBOX_ROW, status: 'error', email_body_text: RECEIPT_TEXT }])
  })

  it('keeps the rows of what is sent to the intake address on purpose: a lone reaction and a mail with nothing in it', async () => {
    const reaction = part({ id: 'part-1', filename: 'reaction.json', contentType: 'text/vnd.google.email-reaction+json' })
    const { client, payloads } = db()
    await fileReceivedMail(client, input({ door: RESEND_DOOR, dedupeKey: 'em_1', mail: mail({ text: 'Okej!', attachments: [reaction] }) }))
    await fileReceivedMail(client, input({ door: RESEND_DOOR, dedupeKey: 'em_2', mail: mail({ text: null, attachments: [] }) }))

    expect(payloads('invoice_inbox_items', 'insert')).toMatchObject([
      { status: 'error', resend_attachment_id: 'part-1', error_message: 'Avvisad: filtypen text/vnd.google.email-reaction+json stöds inte' },
      { status: 'error', error_message: 'Email had no attachments' },
    ])
  })

  it('writes the rejection row of a refused part as the mailbox', async () => {
    const zip = part({ id: 'zip-1', filename: 'kvitton.zip', contentType: 'application/zip' })
    const { client, payloads } = db()
    await fileReceivedMail(client, input({ mail: mail({ attachments: [zip] }) }))

    const [row] = payloads('invoice_inbox_items', 'insert') as Array<Record<string, unknown>>
    expect(row).toMatchObject({ ...MAILBOX_ROW, status: 'error', resend_attachment_id: 'zip-1' })
    expect(uploadAndExtract).not.toHaveBeenCalled()
  })

  it('files the body underlag through the pipeline as the mailbox', async () => {
    const { client } = db()
    await fileReceivedMail(client, input({ mail: mail({ subject: 'Ditt kvitto', text: RECEIPT_TEXT, attachments: [] }) }))

    const [, , , file, source, , matched, options] = vi.mocked(uploadAndExtract).mock.calls[0]
    expect(file.type).toBe('application/pdf')
    expect([source, matched, options]).toEqual(['mail_hunt', null, MAILBOX_PIPELINE])
  })

  describe('a mail that links to its invoice', () => {
    const LINKED = { name: 'Invoice-1234.pdf', buffer: new TextEncoder().encode('%PDF-1.7 faktura').buffer as ArrayBuffer, type: 'application/pdf' as const, host: 'pay.stripe.com' }
    const linkMail = () => mail({ subject: 'Your invoice from Exempel Inc', text: `${RECEIPT_TEXT}\nDownload invoice: https://pay.stripe.com/invoice/acct_1/live_a/pdf?s=em`, attachments: [] })
    const env = process.env.LINKED_DOCUMENTS_COMPANY_IDS
    beforeEach(() => {
      vi.mocked(fetchLinkedDocument).mockResolvedValue(LINKED)
    })
    afterEach(() => {
      if (env === undefined) delete process.env.LINKED_DOCUMENTS_COMPANY_IDS
      else process.env.LINKED_DOCUMENTS_COMPANY_IDS = env
    })

    it('is filed by the invoice fetched from the link, as the mail\'s own document, where the company is switched on', async () => {
      process.env.LINKED_DOCUMENTS_COMPANY_IDS = COMPANY
      const { client } = db()
      const result = await fileReceivedMail(client, input({ mail: linkMail() }))
      expect(result).toMatchObject({ filings: [{ processed: 1, reason: 'email_body', inbox_item_id: ITEM }] })
      const [, , , file, , meta] = vi.mocked(uploadAndExtract).mock.calls[0]
      expect(file).toMatchObject({ name: 'Invoice-1234.pdf', type: 'application/pdf' })
      // Under the mail's key with no attachment id: a redelivery finds it as the body it stands for.
      expect(meta).toMatchObject({ resendEmailId: KEY, bodyText: expect.stringContaining('Download invoice') })
      expect(meta).not.toHaveProperty('resendAttachmentId')
    })

    it('is filed by its text when the link gives no invoice, and never fetched where the company is off', async () => {
      process.env.LINKED_DOCUMENTS_COMPANY_IDS = COMPANY
      vi.mocked(fetchLinkedDocument).mockResolvedValue(null)
      await fileReceivedMail(db().client, input({ mail: linkMail() }))
      expect(vi.mocked(uploadAndExtract).mock.calls[0][3].name).toMatch(/^mail-/)

      vi.clearAllMocks()
      vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: true })
      vi.mocked(uploadAndExtract).mockResolvedValue({ inbox_item_id: ITEM, document_id: DOC } as never)
      delete process.env.LINKED_DOCUMENTS_COMPANY_IDS
      await fileReceivedMail(db().client, input({ mail: linkMail() }))
      expect(fetchLinkedDocument).not.toHaveBeenCalled()
      expect(vi.mocked(uploadAndExtract).mock.calls[0][3].name).toMatch(/^mail-/)
    })
  })

  it("files a forwarded mail's parts as the mailbox, under <part>#<position>", async () => {
    const eml = part({
      id: 'fwd-1',
      filename: 'vidarebefordrat.eml',
      contentType: 'message/rfc822',
      download: vi.fn(async () => ({ filename: 'vidarebefordrat.eml', contentType: 'message/rfc822', buffer: forwardedEml() })),
    })
    const { client } = db()
    await fileReceivedMail(client, input({ mail: mail({ attachments: [eml] }) }))

    const calls = vi.mocked(uploadAndExtract).mock.calls
    expect(calls).toHaveLength(1)
    const [, , , file, source, meta, matched, options] = calls[0]
    expect(file).toMatchObject({ name: 'inner.pdf', type: 'application/pdf' })
    expect([source, matched, options]).toEqual(['mail_hunt', null, MAILBOX_PIPELINE])
    expect(meta).toMatchObject({ resendEmailId: KEY, resendAttachmentId: 'fwd-1#0', subject: 'Er faktura 2002' })
  })

  it('names the mailbox on an SIE file it proposes', async () => {
    const { proposeMailedSIEFile } = await import('@/lib/import/sie-mail-proposal')
    vi.mocked(proposeMailedSIEFile).mockResolvedValue({ outcome: 'proposed', operationId: 'op-1' })
    const sie = part({
      id: 'sie-1',
      filename: 'kassa.se',
      contentType: 'application/octet-stream',
      download: vi.fn(async () => ({
        filename: 'kassa.se',
        contentType: 'application/octet-stream',
        buffer: new TextEncoder().encode('#FLAGGA 0\n#SIETYP 4\n').buffer as ArrayBuffer,
      })),
    })
    const { client } = db()
    await fileReceivedMail(client, input({ mail: mail({ attachments: [sie] }) }))

    expect(vi.mocked(proposeMailedSIEFile).mock.calls[0][3]).toMatchObject({ emailId: KEY, attachmentId: 'sie-1', door: 'mailbox' })
  })

  it('names the history actor on every event it writes, over the quota too', async () => {
    vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: false, scope: 'day', retryAfterSec: 3600 })
    const { client } = db()
    await fileReceivedMail(client, input())

    const actors = vi.mocked(appendProcessingHistory).mock.calls.map(([event]) => event.actor)
    expect(actors.length).toBeGreaterThan(0)
    expect(new Set(actors.map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify({ type: 'system', id: 'mailbox-reader' })]))
  })
})

describe('fileReceivedMail: a part its mail client could not name is what its bytes show', () => {
  const PDF_BYTES = '%PDF-1.7 faktura 2619310'
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])

  function unnamed(
    overrides: Partial<ReceivedMailAttachment> & Pick<ReceivedMailAttachment, 'id'>,
    bytes: string | Uint8Array,
  ): ReceivedMailAttachment {
    const buffer = (typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes).buffer as ArrayBuffer
    return part({
      ...overrides,
      download: vi.fn(async () => ({ filename: overrides.filename ?? 'bilaga-1', contentType: overrides.contentType ?? 'application/octet-stream', buffer })),
    })
  }

  function filedTypes() {
    return vi.mocked(uploadAndExtract).mock.calls.map(([, , , file]) => [file.name, file.type])
  }

  it('files a PDF sent as application/octet-stream with no extension as a PDF', async () => {
    const pdf = unnamed({ id: 'part-1', filename: 'attachment-2._', contentType: 'application/octet-stream' }, PDF_BYTES)
    const { client, payloads } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ attachments: [pdf] }) }))

    expect(result).toMatchObject({ filings: [{ processed: 1, attachments: [{ id: 'part-1', outcome: 'filed' }] }] })
    expect(filedTypes()).toEqual([['attachment-2._', 'application/pdf']])
    expect(payloads('invoice_inbox_items', 'insert')).toEqual([])
  })

  it('files a Faktura.pdf its mail client declared text/plain, alone and next to another PDF', async () => {
    const declaredText = unnamed({ id: 'part-2', filename: 'Faktura_2619310_1.pdf', contentType: 'text/plain' }, PDF_BYTES)
    const { client } = db()
    await fileReceivedMail(client, input({ mail: mail({ attachments: [declaredText] }) }))
    expect(filedTypes()).toEqual([['Faktura_2619310_1.pdf', 'application/pdf']])

    vi.mocked(uploadAndExtract).mockClear()
    // Next to another part it was read as the mail's text alternative and set aside without a row.
    await fileReceivedMail(client, input({ dedupeKey: 'msg-2', mail: mail({ attachments: [part({ id: 'part-1' }), declaredText] }) }))
    expect(filedTypes()).toEqual([
      ['faktura.pdf', 'application/pdf'],
      ['Faktura_2619310_1.pdf', 'application/pdf'],
    ])
  })

  it("still sets aside a mail's plain-text alternative next to its PDF", async () => {
    const text = unnamed({ id: 'part-2', filename: 'ATT00001.txt', contentType: 'text/plain' }, '%PDF- quoted in a note')
    const { client } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ attachments: [part({ id: 'part-1' }), text] }) }))

    expect(result).toMatchObject({ filings: [{ attachments: expect.arrayContaining([{ id: 'part-2', outcome: 'ignored', reason: 'text_part', mime: 'text/plain' }]) }] })
    expect(text.download).not.toHaveBeenCalled()
    expect(filedTypes()).toEqual([['faktura.pdf', 'application/pdf']])
  })

  it('still refuses an unnamed part whose bytes are no document, with the type it was sent as', async () => {
    const binary = unnamed({ id: 'part-1', filename: 'bilaga-1', contentType: 'application/octet-stream' }, 'PK\u0003\u0004 not a document')
    const { client, payloads } = db()
    await fileReceivedMail(client, input({ mail: mail({ attachments: [binary] }) }))

    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(payloads('invoice_inbox_items', 'insert')).toMatchObject([
      { status: 'error', resend_attachment_id: 'part-1', error_message: 'Avvisad: filtypen application/octet-stream stöds inte' },
    ])
  })

  it("sets aside a shop's small inline pictures sent as application/octet-stream and files the order mail by its body", async () => {
    const pictures = [1, 2].map((n) =>
      unnamed({ id: `part-${n}`, filename: `bilaga-${n}`, contentType: 'application/octet-stream', contentDisposition: 'inline', contentId: `<p${n}@shop>`, size: 3_000 }, PNG_BYTES),
    )
    const { client, payloads } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ subject: 'Din beställning', text: RECEIPT_TEXT, attachments: pictures }) }))

    expect(result).toMatchObject({
      filings: [
        {
          processed: 1,
          reason: 'email_body',
          attachments: [
            { id: 'part-1', outcome: 'ignored', reason: 'signature_image', mime: 'image/png' },
            { id: 'part-2', outcome: 'ignored', reason: 'signature_image', mime: 'image/png' },
          ],
        },
      ],
    })
    expect(payloads('invoice_inbox_items', 'insert')).toEqual([])
    // Only the body is filed.
    expect(uploadAndExtract).toHaveBeenCalledTimes(1)
    expect(filedTypes()[0][1]).toBe('application/pdf')
  })

  it('files a photo sent as application/octet-stream as an attachment, as the image its bytes show', async () => {
    const photo = unnamed({ id: 'part-1', filename: 'bilaga-1', contentType: 'application/octet-stream', contentDisposition: 'attachment', size: 900_000 }, PNG_BYTES)
    const { client } = db()
    await fileReceivedMail(client, input({ mail: mail({ attachments: [photo] }) }))

    expect(filedTypes()).toEqual([['bilaga-1', 'image/png']])
  })

  it("reads a forwarded mail's unnamed part the same way", async () => {
    const eml = [
      'From: Leverantoren <no-reply@leverantor.example>',
      'Subject: Er faktura 2002',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="OUTER"',
      '',
      '--OUTER',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Se bifogad faktura',
      '--OUTER',
      'Content-Type: application/octet-stream',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment',
      '',
      Buffer.from(PDF_BYTES).toString('base64'),
      '--OUTER--',
      '',
    ].join('\r\n')
    const forwarded = unnamed({ id: 'fwd-1', filename: 'vidarebefordrat.eml', contentType: 'message/rfc822' }, eml)
    const { client } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ attachments: [forwarded] }) }))

    expect(result).toMatchObject({ filings: [{ attachments: expect.arrayContaining([{ id: 'fwd-1#0', outcome: 'filed', inbox_item_id: ITEM }]) }] })
    expect(filedTypes()).toEqual([[expect.any(String), 'application/pdf']])
  })
})

describe("fileReceivedMail as a person's own upload", () => {
  const UPLOAD_DOOR: ReceivedMailDoor = {
    arrivalSource: 'upload',
    fetchedBy: { type: 'user', user_id: 'person-1' },
    historyActor: { type: 'user', id: 'person-1' },
  }
  const uploadInput = (overrides: Partial<FileReceivedMailInput> = {}) =>
    input({
      door: UPLOAD_DOOR,
      dedupeKey: 'abc',
      targets: [{ companyId: COMPANY, userId: 'person-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
      ...overrides,
    })

  it('files as the person: inbox source upload, the door in channel_context, the person on every event', async () => {
    const { client, payloads } = db()
    await fileReceivedMail(client, uploadInput())

    const [, userId, , , source, , matched, options] = vi.mocked(uploadAndExtract).mock.calls[0]
    // No actorId: DocumentIngested names the uploading person, as any upload.
    expect([userId, source, matched, options]).toEqual(['person-1', 'upload', null, { channelContext: { intake_source: 'upload' } }])
    expect(historyEvents('InboundMailReceived')[0]).toMatchObject({ actor: { type: 'user', id: 'person-1' } })
    const [arrival] = payloads('arrivals', 'upsert') as Array<Record<string, unknown>>
    expect(arrival).toMatchObject({ source: 'upload', source_ref: 'abc', fetched_by: { type: 'user', user_id: 'person-1' } })
    expect(vi.mocked(uploadAndExtract).mock.calls[0][5]).toMatchObject({ resendEmailId: 'upload:abc' })
    expect(historyEvents('InboundMailReceived')[0]).toMatchObject({
      correlationId: receivedMailHistoryId('upload:abc'),
      payload: { door: 'upload', mail_key: 'upload:abc', inbox_id: null },
    })
  })
})

describe('fileReceivedMail keeps two doors apart', () => {
  it.each([
    ['an empty id', ''],
    ['an id the arrival would trim', 'msg-1 '],
    ['an id the arrival would cut', 'x'.repeat(600)],
  ])('files nothing under %s', async (_case, dedupeKey) => {
    const { client, tables } = db()
    await expect(fileReceivedMail(client, input({ dedupeKey }))).rejects.toThrow(/fileReceivedMail/)
    expect(tables()).toEqual([])
    expect(checkInboxUploadRateLimit).not.toHaveBeenCalled()
    expect(appendProcessingHistory).not.toHaveBeenCalled()
  })

  it("keys the inbox rows and history under the door's prefix, and the arrival under the door's own id", async () => {
    const { client, findCalls, payloads } = db()
    await fileReceivedMail(client, input())

    expect(findCalls('invoice_inbox_items', 'eq')).toEqual(expect.arrayContaining([['resend_email_id', KEY]]))
    expect(vi.mocked(uploadAndExtract).mock.calls[0][5]).toMatchObject({ resendEmailId: KEY })
    expect(historyEvents('InboundMailReceived')[0]).toMatchObject({ correlationId: HISTORY_ID, payload: { door: 'mailbox', mail_key: KEY } })
    // One arrival per message across the receipt hunt and a reader: ('mailbox', <message id>).
    expect(payloads('arrivals', 'upsert')[0]).toMatchObject({ source: 'mailbox', source_ref: MESSAGE_ID })
  })

  it('files nothing for the intake address under a key that carries a door prefix', async () => {
    const { client, tables } = db()
    const intake: ReceivedMailDoor = { arrivalSource: 'intake_email', fetchedBy: { type: 'webhook', label: 'resend-inbound' }, historyActor: { type: 'system', id: 'resend-inbound' } }
    await expect(fileReceivedMail(client, input({ door: intake, dedupeKey: 'mailbox:msg-1' }))).rejects.toThrow(/door prefix/)
    expect(tables()).toEqual([])
  })

  it("keys a part whose id holds '#' so it cannot pose as a forwarded mail's part", async () => {
    const { client, findCalls } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ attachments: [part({ id: 'part#0' }), part({ id: '50%' })] }) }))

    const keys = vi.mocked(uploadAndExtract).mock.calls.map((call) => call[5]?.resendAttachmentId)
    expect(keys).toEqual(['part%230', '50%25'])
    expect(findCalls('invoice_inbox_items', 'eq')).toEqual(expect.arrayContaining([['resend_attachment_id', 'part%230']]))
    expect(result).toMatchObject({ filings: [{ attachments: [{ id: 'part%230' }, { id: '50%25' }] }] })
  })

  it('files a company named twice once, and does not record it again as not processed', async () => {
    const { client, payloads } = db()
    const target = { companyId: COMPANY, userId: 'owner-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }
    const result = await fileReceivedMail(
      client,
      input({ targets: [target, { ...target, userId: 'someone-else' }], notProcessed: [{ ...target, inboxId: 'inbox-2' }] }),
    )

    expect(result).toMatchObject({ handedBack: false, filings: [{ companyId: COMPANY }] })
    expect(result.handedBack === false && result.filings).toHaveLength(1)
    expect(checkInboxUploadRateLimit).toHaveBeenCalledTimes(1)
    expect(uploadAndExtract).toHaveBeenCalledTimes(1)
    expect(vi.mocked(uploadAndExtract).mock.calls[0][1]).toBe('owner-1')
    const received = historyEvents('InboundMailReceived')
    expect(received).toHaveLength(1)
    expect(received[0].payload).toMatchObject({ outcome: 'attachments' })
    expect(payloads('arrivals', 'upsert')).toHaveLength(1)
  })
})

describe('fileReceivedMail: a forwarded mail of many parts, per door', () => {
  function nestedEml(parts: number): ArrayBuffer {
    const lines = [
      'From: Leverantoren <no-reply@leverantor.example>',
      'Subject: Fakturor',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="OUTER"',
      '',
    ]
    for (let i = 0; i < parts; i++) {
      lines.push(
        '--OUTER',
        `Content-Type: application/pdf; name="f${i}.pdf"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="f${i}.pdf"`,
        '',
        Buffer.from(`%PDF-1.4 faktura ${i}`).toString('base64'),
      )
    }
    lines.push('--OUTER--', '')
    return new TextEncoder().encode(lines.join('\r\n')).buffer as ArrayBuffer
  }
  const forwarded = (parts: number) =>
    part({
      id: 'fwd-1',
      filename: 'fakturor.eml',
      contentType: 'message/rfc822',
      download: vi.fn(async () => ({ filename: 'fakturor.eml', contentType: 'message/rfc822', buffer: nestedEml(parts) })),
    })

  it("counts the forwarded mail's parts against the mail's 20 documents for a mailbox, and records the rest", async () => {
    const { client } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ attachments: [forwarded(30)] }) }))

    // The .eml's wrapper is no document of its own: 20 of its 30 parts are filed.
    const keys = vi.mocked(uploadAndExtract).mock.calls.map((call) => call[5]?.resendAttachmentId)
    expect(keys).toEqual(Array.from({ length: 20 }, (_, i) => `fwd-1#${i}`))
    expect(historyEvents('AttachmentsTruncated')).toEqual([
      expect.objectContaining({
        correlationId: HISTORY_ID,
        actor: { type: 'system', id: 'mailbox-reader' },
        payload: { total: 30, processed: 20, dropped: 10, forwarded: true },
      }),
    ])
    // The door is told how many parts went unread.
    expect(result).toMatchObject({ filings: [{ truncated: 10 }] })
  })

  it('files a forwarded PDF next to 19 direct ones: only parts that become documents count', async () => {
    const direct = Array.from({ length: 19 }, (_, i) => part({ id: `pdf-${i}`, filename: `f${i}.pdf` }))
    const { client } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ attachments: [...direct, forwarded(1)] }) }))

    const keys = vi.mocked(uploadAndExtract).mock.calls.map((call) => call[5]?.resendAttachmentId)
    expect(keys).toEqual([...direct.map((d) => d.id), 'fwd-1#0'])
    expect(historyEvents('AttachmentsTruncated')).toEqual([])
    expect(result.handedBack === false && result.filings[0]).not.toHaveProperty('truncated')
  })

  it('classifies a forward whole before the caps: a dropped PDF beside its logo does not turn it into a body-only mail', async () => {
    const logoForward = [
      'From: Butiken <no-reply@butik.example>',
      'Subject: Kvitto',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="OUTER"',
      '',
      '--OUTER',
      'Content-Type: multipart/related; boundary="REL"',
      '',
      '--REL',
      'Content-Type: text/html; charset=utf-8',
      '',
      `<p>${RECEIPT_TEXT.replace(/\n/g, '<br>')}</p><img src="cid:logo@butik">`,
      '--REL',
      'Content-Type: image/png; name="logo.png"',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <logo@butik>',
      'Content-Disposition: inline; filename="logo.png"',
      '',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64'),
      '--REL--',
      '--OUTER',
      'Content-Type: application/pdf; name="kvitto.pdf"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="kvitto.pdf"',
      '',
      Buffer.from('%PDF-1.4 kvitto').toString('base64'),
      '--OUTER--',
      '',
    ].join('\r\n')
    const fwdB = part({
      id: 'fwd-b',
      filename: 'kvitto.eml',
      contentType: 'message/rfc822',
      download: vi.fn(async () => ({ filename: 'kvitto.eml', contentType: 'message/rfc822', buffer: new TextEncoder().encode(logoForward).buffer as ArrayBuffer })),
    })
    // 18 direct PDFs and the first forward's 2 parts spend the mail's 20 documents before the second forward.
    const direct = Array.from({ length: 18 }, (_, i) => part({ id: `pdf-${i}`, filename: `f${i}.pdf` }))
    const fwdA = { ...forwarded(2), id: 'fwd-a' }
    const { client } = db()
    const result = await fileReceivedMail(client, input({ mail: mail({ attachments: [...direct, fwdA, fwdB] }) }))

    const keys = vi.mocked(uploadAndExtract).mock.calls.map((call) => call[5]?.resendAttachmentId)
    // Neither the body of the second forward nor its PDF is filed: the PDF is past the cap and recorded.
    expect(keys).toEqual([...direct.map((d) => d.id), 'fwd-a#0', 'fwd-a#1'])
    expect(keys).not.toContain('fwd-b')
    expect(historyEvents('AttachmentsTruncated')[0]).toMatchObject({ payload: { total: 4, processed: 3, dropped: 1, forwarded: true } })
    expect(result).toMatchObject({ filings: [{ truncated: 1 }] })
  })

  it('files every receipt of a batch forwarded as attachments, each with its inline logos, and reports nothing dropped', async () => {
    // A receipt mail forwarded as an attachment: its HTML shows 12 logos by content id, and the receipt is a PDF.
    function receiptForward(n: number): ArrayBuffer {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64')
      const lines = [
        'From: Butiken <no-reply@butik.example>',
        `Subject: Kvitto ${n}`,
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="OUTER"',
        '',
        '--OUTER',
        'Content-Type: multipart/related; boundary="REL"',
        '',
        '--REL',
        'Content-Type: text/html; charset=utf-8',
        '',
        `<p>Kvitto ${n}</p>` + Array.from({ length: 12 }, (_, i) => `<img src="cid:logo${i}@butik">`).join(''),
      ]
      for (let i = 0; i < 12; i++) {
        lines.push('--REL', 'Content-Type: image/png', 'Content-Transfer-Encoding: base64', `Content-ID: <logo${i}@butik>`, `Content-Disposition: inline; filename="logo${i}.png"`, '', png)
      }
      lines.push(
        '--REL--',
        '--OUTER',
        `Content-Type: application/pdf; name="kvitto-${n}.pdf"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="kvitto-${n}.pdf"`,
        '',
        Buffer.from(`%PDF-1.4 kvitto ${n}`).toString('base64'),
        '--OUTER--',
        '',
      )
      return new TextEncoder().encode(lines.join('\r\n')).buffer as ArrayBuffer
    }
    const batch = Array.from({ length: 8 }, (_, n) =>
      part({
        id: `fwd-${n}`,
        filename: `kvitto-${n}.eml`,
        contentType: 'message/rfc822',
        download: vi.fn(async () => ({ filename: `kvitto-${n}.eml`, contentType: 'message/rfc822', buffer: receiptForward(n) })),
      }),
    )

    for (const door of [RESEND_DOOR, DOOR]) {
      vi.mocked(uploadAndExtract).mockClear()
      vi.mocked(appendProcessingHistory).mockClear()
      const result = await fileReceivedMail(
        db().client,
        input({ door, dedupeKey: door === RESEND_DOOR ? 'em_1' : MESSAGE_ID, mail: mail({ attachments: batch }) }),
      )

      // 8 x 12 logos is past the parts the history names: none of them costs a receipt.
      const files = vi.mocked(uploadAndExtract).mock.calls.map((call) => call[3].name)
      expect(files).toEqual(Array.from({ length: 8 }, (_, n) => `kvitto-${n}.pdf`))
      expect(historyEvents('AttachmentsTruncated')).toEqual([])
      expect(result.handedBack === false && result.filings[0]).not.toHaveProperty('truncated')
    }
  })

  it("counts a forwarded mail's parts against the caps at the intake address too, and records the rest for its Inkorg line", async () => {
    const { client } = db()
    const result = await fileReceivedMail(client, input({ door: RESEND_DOOR, dedupeKey: 'em_1', mail: mail({ attachments: [forwarded(30)] }) }))

    expect(uploadAndExtract).toHaveBeenCalledTimes(20)
    expect(historyEvents('AttachmentsTruncated')).toEqual([
      expect.objectContaining({
        correlationId: 'em_1',
        actor: { type: 'system', id: 'resend-inbound' },
        payload: { total: 30, processed: 20, dropped: 10, forwarded: true },
      }),
    ])
    // The intake address's answer is as it was: the count is in the history, not the answer.
    expect(result.handedBack === false && result.filings[0]).not.toHaveProperty('truncated')
  })
})

describe('fileReceivedMail: what a door asks of the pipeline and the quota', () => {
  it("charges no quota for a person's upload the route already charged, and refuses that for any other door", async () => {
    const upload: ReceivedMailDoor = { arrivalSource: 'upload', fetchedBy: { type: 'user', user_id: 'person-1' }, historyActor: { type: 'user', id: 'person-1' } }
    await fileReceivedMail(db().client, input({ door: upload, dedupeKey: 'abc', quotaAlreadyCharged: true }))
    expect(checkInboxUploadRateLimit).not.toHaveBeenCalled()
    expect(uploadAndExtract).toHaveBeenCalledTimes(1)

    const { client, tables } = db()
    await expect(fileReceivedMail(client, input({ quotaAlreadyCharged: true }))).rejects.toThrow(/upload door/)
    expect(tables()).toEqual([])
  })

    it('defers the reading of every document when the door asks', async () => {
    const { client } = db()
    await fileReceivedMail(client, input({ deferExtraction: true }))
    expect(vi.mocked(uploadAndExtract).mock.calls[0][7]).toEqual({
      channelContext: { intake_source: 'mailbox' },
      actorId: 'mailbox-reader',
      deferExtraction: true,
    })
  })

  it('tells another door when the day quota takes mail again, and leaves the intake answer as it was', async () => {
    vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: false, scope: 'day', retryAfterSec: 3600 })
    const { client } = db()
    expect(await fileReceivedMail(client, input())).toMatchObject({ filings: [{ reason: 'rate_limited', retryAfterSec: 3600 }] })

    const intake = await fileReceivedMail(db().client, input({ door: RESEND_DOOR, dedupeKey: 'em_1' }))
    expect(intake.handedBack === false && intake.filings[0]).not.toHaveProperty('retryAfterSec')
  })
})

describe('fileReceivedMail: one mail whose body is the receipt, through two doors', () => {
  const EARLIER_DOC = '20000000-0000-4000-8000-000000000009'
  const SAVED_MAIL_DOOR: ReceivedMailDoor = {
    arrivalSource: 'upload',
    fetchedBy: { type: 'user', user_id: 'person-1' },
    historyActor: { type: 'user', id: 'person-1' },
  }
  const bodyMail = (messageId: string | null = '<m1@supplier.example>') =>
    mail({ subject: 'Ditt kvitto', text: RECEIPT_TEXT, attachments: [], messageId })

  /**
   * The body another door filed: answered only to a read by the mail's
   * Message-ID (in any of its stored forms), never to this door's own key.
   */
  function dbWithOtherDoorsBody(
    storedMessageId = '<m1@supplier.example>',
    { storedFrom = 'Leverantoren <billing@supplier.example>', alreadyRecorded = false } = {},
  ) {
    const items: TableMockResolver = (calls) => {
      const byMessageId = calls.find((c) => c.method === 'in' && c.args[0] === 'raw_email_payload->>messageId')
      if (byMessageId) {
        return {
          data: (byMessageId.args[1] as string[]).includes(storedMessageId)
            ? [{ id: EXISTING_ITEM, document_id: EARLIER_DOC, email_from: storedFrom }]
            : [],
        }
      }
      if (calls.some((c) => c.method === 'is')) return { data: [] }
      return { data: null }
    }
    // This door's key has recorded the repeat already (a redelivery), or not.
    const history: TableMockResolver = () => ({ data: alreadyRecorded ? [{ event_id: 'ev-1' }] : [] })
    const mock = createTableMockSupabase({ invoice_inbox_items: items, processing_history: history, arrivals: { data: null }, arrival_outputs: { data: null } })
    return { ...mock, client: mock.supabase as unknown as SupabaseClient }
  }

  it('joins the body the intake address filed when the mailbox reader brings the same mail, and says so as a repeat', async () => {
    const { client, findCalls } = dbWithOtherDoorsBody()
    const result = await fileReceivedMail(client, input({ mail: bodyMail() }))

    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(result).toMatchObject({ filings: [{ processed: 0, reason: 'email_body_duplicate', inbox_item_id: EXISTING_ITEM }] })
    // Read per company, never this door's own key, never an error row or a row without a file.
    expect(findCalls('invoice_inbox_items', 'neq')).toEqual(expect.arrayContaining([['resend_email_id', KEY], ['status', 'error']]))
    expect(findCalls('invoice_inbox_items', 'in')).toContainEqual(['raw_email_payload->>messageId', ['m1@supplier.example', '<m1@supplier.example>']])
    expect(historyEvents('DocumentDuplicateSkipped')).toEqual([
      expect.objectContaining({
        companyId: COMPANY,
        aggregateId: EARLIER_DOC,
        actor: { type: 'system', id: 'mailbox-reader' },
        payload: { channel: 'mailbox', document_id: EARLIER_DOC, inbox_item_id: EXISTING_ITEM, reason: 'duplicate_content' },
      }),
    ])
  })

  it('joins it when the same mail is sent to the address after its saved copy was uploaded, whichever form the header came in', async () => {
    const { client } = dbWithOtherDoorsBody('m1@supplier.example')
    const result = await fileReceivedMail(client, input({ door: RESEND_DOOR, dedupeKey: 'em_1', mail: bodyMail(' <m1@supplier.example> ') }))

    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(result).toMatchObject({ filings: [{ reason: 'email_body_duplicate', inbox_item_id: EXISTING_ITEM }] })
    expect(historyEvents('DocumentDuplicateSkipped')[0]).toMatchObject({ payload: { channel: 'email' }, actor: { type: 'system', id: 'resend-inbound' } })

    const upload = await fileReceivedMail(dbWithOtherDoorsBody().client, input({ door: SAVED_MAIL_DOOR, dedupeKey: 'abc', mail: bodyMail(), quotaAlreadyCharged: true }))
    expect(upload).toMatchObject({ filings: [{ reason: 'email_body_duplicate' }] })
    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(historyEvents('DocumentDuplicateSkipped')[1]).toMatchObject({ payload: { channel: 'upload' }, actor: { type: 'user', id: 'person-1' } })
  })

  it('files its own body when the same Message-ID came from another sender: a Message-ID alone is the sender\'s word', async () => {
    const { client } = dbWithOtherDoorsBody('<m1@supplier.example>', { storedFrom: 'someone@elsewhere.example' })
    expect(await fileReceivedMail(client, input({ mail: bodyMail() }))).toMatchObject({ filings: [{ processed: 1, reason: 'email_body' }] })
    expect(uploadAndExtract).toHaveBeenCalledTimes(1)
    expect(historyEvents('DocumentDuplicateSkipped')).toEqual([])
  })

  it('records the repeat once per door key: the same door delivering the mail again adds nothing', async () => {
    const { client, findCalls } = dbWithOtherDoorsBody('<m1@supplier.example>', { alreadyRecorded: true })
    const result = await fileReceivedMail(client, input({ mail: bodyMail() }))

    expect(result).toMatchObject({ filings: [{ reason: 'email_body_duplicate', inbox_item_id: EXISTING_ITEM }] })
    expect(historyEvents('DocumentDuplicateSkipped')).toEqual([])
    expect(findCalls('processing_history', 'eq')).toEqual(
      expect.arrayContaining([['event_type', 'DocumentDuplicateSkipped'], ['correlation_id', HISTORY_ID], ['payload->>inbox_item_id', EXISTING_ITEM]]),
    )
  })

  it("files the body when no door has this mail's Message-ID yet, and keys by the door alone for a mail without one", async () => {
    const { client } = dbWithOtherDoorsBody('<other@supplier.example>')
    expect(await fileReceivedMail(client, input({ mail: bodyMail() }))).toMatchObject({ filings: [{ processed: 1, reason: 'email_body' }] })
    expect(uploadAndExtract).toHaveBeenCalledTimes(1)

    const without = dbWithOtherDoorsBody()
    expect(await fileReceivedMail(without.client, input({ mail: bodyMail(null) }))).toMatchObject({ filings: [{ reason: 'email_body' }] })
    expect(without.findCalls('invoice_inbox_items', 'in')).toEqual([])
    expect(historyEvents('DocumentDuplicateSkipped')).toEqual([])
  })
})

describe('fileReceivedMail when the Inkorg could store nothing of the mail', () => {
  const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const REFUSED = { code: '57014', message: 'canceling statement due to statement timeout' }
  const target = (companyId: string) => ({ companyId, userId: 'owner-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false })

  /** An Inkorg that answers an insert of an error row with what `refusal` says; null stores it. */
  function dbRefusing(refusal: (row: Record<string, unknown>) => { code: string; message: string } | null, held: { id: string } | null = null) {
    const mock = createTableMockSupabase({
      invoice_inbox_items: (calls) => {
        const row = calls.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown> | undefined
        if (row) {
          const error = refusal(row)
          return error ? { error } : { data: { id: 'error-row' } }
        }
        if (calls.some((c) => c.method === 'is')) return { data: [] }
        // The row another delivery left at the key, seen by a read made after this one's insert met it.
        return { data: mock.payloads('invoice_inbox_items', 'insert').length > 0 ? held : null }
      },
      arrivals: (calls) => {
        const upsert = calls.find((c) => c.method === 'upsert')
        return upsert ? { data: [{ ...(upsert.args[0] as Record<string, unknown>), created_at: '2026-04-20T10:00:05Z' }] } : { data: null }
      },
      arrival_outputs: { data: null },
    })
    return { ...mock, client: mock.supabase as unknown as SupabaseClient }
  }
  const bodyMail = () => mail({ subject: 'Ditt kvitto', text: RECEIPT_TEXT, attachments: [], original: null })

  it('fails the filing, so the door delivers the mail again, and records no arrival that would say it is handled', async () => {
    vi.mocked(uploadAndExtract).mockRejectedValue(new Error('Failed to create inbox item: canceling statement'))
    const { client, payloads } = dbRefusing(() => REFUSED)

    await expect(fileReceivedMail(client, input({ mail: bodyMail() }))).rejects.toThrow(/statement timeout/)
    expect(historyEvents('InboundMailReceived')).toEqual([])
    // The mailbox reader passes over a mail that has an arrival.
    expect(payloads('arrivals', 'upsert')).toEqual([])
  })

  it('still answers as before when the error row was stored', async () => {
    vi.mocked(uploadAndExtract).mockRejectedValue(new Error('storage down'))
    const { client, payloads } = dbRefusing(() => null)

    expect(await fileReceivedMail(client, input({ mail: bodyMail() }))).toMatchObject({ filings: [{ processed: 0, reason: 'no_attachments' }] })
    expect(payloads('invoice_inbox_items', 'insert')).toMatchObject([{ status: 'error', email_body_text: RECEIPT_TEXT }])
    expect(historyEvents('InboundMailReceived')).toHaveLength(1)
    expect(payloads('arrivals', 'upsert')).toHaveLength(1)
  })

  it.each([
    ['refused for its type', part({ id: 'zip-1', filename: 'kvitton.zip', contentType: 'application/zip' })],
    ['that could not be downloaded', part({ id: 'pdf-1', download: vi.fn(async () => { throw new Error('503') }) })],
  ])('fails for a part %s that left no row either, after the other parts are filed', async (_case, lost) => {
    const { client, payloads } = dbRefusing(() => REFUSED)

    await expect(
      fileReceivedMail(client, input({ mail: mail({ attachments: [lost, part({ id: 'part-2' })], original: null }) })),
    ).rejects.toThrow(/statement timeout/)
    expect(vi.mocked(uploadAndExtract).mock.calls.map((call) => call[5]?.resendAttachmentId)).toEqual(['part-2'])
    expect(historyEvents('InboundMailReceived')).toEqual([])
    expect(payloads('arrivals', 'upsert')).toEqual([])
  })

  it("files a mail's body in place of its refused parts before it fails", async () => {
    const zip = part({ id: 'zip-1', filename: 'kvitton.zip', contentType: 'application/zip' })
    const { client } = dbRefusing(() => REFUSED)

    await expect(fileReceivedMail(client, input({ mail: mail({ text: RECEIPT_TEXT, attachments: [zip], original: null }) }))).rejects.toThrow()
    expect(vi.mocked(uploadAndExtract).mock.calls.map((call) => call[3].type)).toEqual(['application/pdf'])
  })

  it("reads a row an overlapping delivery left at the part's key as stored, and names it", async () => {
    const zip = part({ id: 'zip-1', filename: 'kvitton.zip', contentType: 'application/zip' })
    const { client } = dbRefusing(() => ({ code: '23505', message: 'duplicate key value violates unique constraint' }), { id: EXISTING_ITEM })

    expect(await fileReceivedMail(client, input({ mail: mail({ attachments: [zip], original: null }) }))).toMatchObject({
      filings: [{ attachments: [{ id: 'zip-1', outcome: 'rejected', inbox_item_id: EXISTING_ITEM }] }],
    })
  })

  it("files the other companies' copies and records them before it fails", async () => {
    vi.mocked(uploadAndExtract).mockImplementation(async (_db, _user, companyId) => {
      if (companyId === COMPANY) throw new Error('storage down')
      return { inbox_item_id: ITEM, document_id: DOC } as never
    })
    const { client, payloads } = dbRefusing((row) => (row.company_id === COMPANY ? REFUSED : null))

    await expect(
      fileReceivedMail(client, input({ door: RESEND_DOOR, dedupeKey: 'em_1', mail: bodyMail(), targets: [target(COMPANY), target(OTHER)] })),
    ).rejects.toThrow(/statement timeout/)
    expect(historyEvents('InboundMailReceived')).toMatchObject([{ companyId: OTHER, payload: { outcome: 'email_body', inbox_item_id: ITEM } }])
    expect(payloads('arrivals', 'upsert')).toMatchObject([{ company_id: OTHER }])
  })
})
