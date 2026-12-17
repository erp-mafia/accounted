/**
 * POST /upload with a saved mail (.eml): read with mailparser and filed
 * through fileReceivedMail as the person's own upload, so its attachments
 * and its body receipt become documents exactly as a mailed one's do. The
 * upload pipeline (uploadAndExtract) is mocked; fileReceivedMail runs.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, parseJsonResponse, testRoutes, type TableMockResolver } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/extensions/general/invoice-inbox/lib/upload-and-extract')>()
  return { ...actual, uploadAndExtract: vi.fn() }
})
vi.mock('@/lib/rate-limits/inbox', () => ({ checkInboxUploadRateLimit: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-id') }))
// The real parser, watched: a refused request must not reach it.
vi.mock('mailparser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('mailparser')>()
  return { ...actual, simpleParser: vi.fn(actual.simpleParser) }
})
// The SIE import's mail module is real: an uploaded mail must never reach its proposal.

import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { uploadAndExtract, MAX_FILE_SIZE } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { MAX_RAW_EMAIL_BYTES } from '@/extensions/general/invoice-inbox/lib/inbound-arrival'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'
import { receivedMailHistoryId } from '@/lib/intake/received-mail'
import { appendProcessingHistory } from '@/lib/processing-history/append'
import { simpleParser } from 'mailparser'

const route = testRoutes(invoiceInboxExtension).find((r) => r.method === 'POST' && r.path === '/upload')!

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PERSON = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ITEM = '10000000-0000-4000-8000-000000000001'
const DOC = '20000000-0000-4000-8000-000000000001'
const ERROR_ROW = '30000000-0000-4000-8000-000000000001'

const RECEIPT_TEXT =
  'Kvitto order 4711\nPremium, 12 manader 1 188,00 kr\nMoms 25% 237,60 kr\nTotalt 1 188,00 kr\n' +
  'Betalt med kort som slutar pa 1234 den 20 april 2026\nLeverantoren AB, Gatan 1, 111 11 Stockholm'

function eml(parts: { text?: string; attachment?: { name: string; type: string; bytes: Uint8Array } }): string {
  const head = [
    'From: Leverantoren AB <billing@supplier.example>',
    'To: anna@company.example',
    'Subject: Faktura 1001',
    'Date: Mon, 20 Apr 2026 10:00:00 +0000',
    'Message-ID: <m1@supplier.example>',
    'MIME-Version: 1.0',
  ]
  if (!parts.attachment) {
    return [...head, 'Content-Type: text/plain; charset=utf-8', '', parts.text ?? '', ''].join('\r\n')
  }
  return [
    ...head,
    'Content-Type: multipart/mixed; boundary="B"',
    '',
    '--B',
    'Content-Type: text/plain; charset=utf-8',
    '',
    parts.text ?? '',
    '--B',
    `Content-Type: ${parts.attachment.type}; name="${parts.attachment.name}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${parts.attachment.name}"`,
    '',
    Buffer.from(parts.attachment.bytes).toString('base64').replace(/.{76}/g, '$&\r\n'),
    '--B--',
    '',
  ].join('\r\n')
}

/** The file's id (the arrival's source_ref), and its key in the inbox rows. */
const idOf = (content: string) => createHash('sha256').update(content).digest('hex')
const keyOf = (content: string) => `upload:${idOf(content)}`

function db() {
  const items: TableMockResolver = (calls) => {
    if (calls.some((c) => c.method === 'insert')) return { data: { id: ERROR_ROW } }
    if (calls.some((c) => c.method === 'in' && c.args[0] === 'id')) return { data: [{ id: ITEM, document_id: DOC }] }
    if (calls.some((c) => c.method === 'is')) return { data: [] }
    return { data: null }
  }
  const arrivals: TableMockResolver = (calls) => {
    const upsert = calls.find((c) => c.method === 'upsert')
    if (upsert) return { data: [{ ...(upsert.args[0] as Record<string, unknown>), id: '40000000-0000-4000-8000-000000000001' }] }
    return { data: null }
  }
  const mock = createTableMockSupabase({ invoice_inbox_items: items, arrivals, arrival_outputs: { data: null } })
  const storageUpload = vi.fn().mockResolvedValue({ data: {}, error: null })
  Object.assign(mock.supabase, { storage: { from: vi.fn(() => ({ upload: storageUpload })) } })
  return { ...mock, storageUpload }
}

function ctxFor(supabase: unknown): ExtensionContext {
  return {
    userId: PERSON,
    companyId: COMPANY,
    extensionId: 'invoice-inbox',
    requestId: 'req_test',
    supabase,
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    services: {},
  } as unknown as ExtensionContext
}

function uploadRequest(file: File): Request {
  const form = new FormData()
  form.append('file', file)
  return new Request('http://localhost:3000/upload', { method: 'POST', body: form })
}

async function upload(content: string, name = 'faktura.eml', type = 'message/rfc822') {
  const mock = db()
  const response = await route.handler(uploadRequest(new File([content], name, { type })), ctxFor(mock.supabase))
  return { ...(await parseJsonResponse<{ data?: Record<string, unknown>; error?: { code: string; message: string } }>(response)), mock }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: true })
  vi.mocked(uploadAndExtract).mockResolvedValue({ inbox_item_id: ITEM, document_id: DOC } as never)
})

describe('POST /upload with a saved mail (.eml)', () => {
  it("files the mail's PDF attachment as the person's own upload, and keeps the whole mail on its arrival", async () => {
    const content = eml({ text: 'Se bifogad faktura.', attachment: { name: 'faktura.pdf', type: 'application/pdf', bytes: new TextEncoder().encode('%PDF-1.4 faktura') } })
    const { status, body, mock } = await upload(content)

    expect(status).toBe(200)
    expect(body.data).toEqual({ inbox_item_id: ITEM, inbox_item_ids: [ITEM], pending_operation_ids: [], nothing_to_file: false, already_had: false, truncated: 0 })
    // One request, one charge against the company's quota: the route's, before the file was read.
    expect(checkInboxUploadRateLimit).toHaveBeenCalledTimes(1)
    expect(simpleParser).toHaveBeenCalled()
    expect(uploadAndExtract).toHaveBeenCalledTimes(1)
    const [, userId, companyId, file, source, meta, matched, options] = vi.mocked(uploadAndExtract).mock.calls[0]
    expect([userId, companyId, file.name, file.type, source, matched]).toEqual([PERSON, COMPANY, 'faktura.pdf', 'application/pdf', 'upload', null])
    expect(new TextDecoder().decode(file.buffer)).toBe('%PDF-1.4 faktura')
    // Read after the answer, as the dashboard's own upload is.
    expect(options).toEqual({ channelContext: { intake_source: 'upload' }, deferExtraction: true })
    expect(meta).toMatchObject({
      from: '"Leverantoren AB" <billing@supplier.example>',
      subject: 'Faktura 1001',
      messageId: '<m1@supplier.example>',
      receivedAt: '2026-04-20T10:00:00.000Z',
      resendEmailId: keyOf(content),
      resendAttachmentId: '0',
    })
    // The person on the mail's history event, the upload door on its arrival.
    const received = vi.mocked(appendProcessingHistory).mock.calls.map(([e]) => e).find((e) => e.eventType === 'InboundMailReceived')
    expect(received).toMatchObject({ actor: { type: 'user', id: PERSON }, correlationId: receivedMailHistoryId(keyOf(content)), payload: { mail_key: keyOf(content) } })
    const [arrival] = mock.payloads('arrivals', 'upsert') as Array<Record<string, unknown>>
    expect(arrival).toMatchObject({ source: 'upload', source_ref: idOf(content), fetched_by: { type: 'user', user_id: PERSON }, original_mime: 'message/rfc822' })
    expect(mock.storageUpload).toHaveBeenCalledTimes(1)
  })

  it('files a body-only receipt as the mail body underlag', async () => {
    const content = eml({ text: RECEIPT_TEXT })
    const { status, body } = await upload(content, 'kvitto.eml', '')

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ inbox_item_id: ITEM, nothing_to_file: false })
    const [, , , file, source, meta] = vi.mocked(uploadAndExtract).mock.calls[0]
    expect(file).toMatchObject({ name: 'mail-Faktura_1001.pdf', type: 'application/pdf' })
    expect(source).toBe('upload')
    expect(meta).toMatchObject({ resendEmailId: keyOf(content) })
    expect(meta).not.toHaveProperty('resendAttachmentId')
  })

  it('answers calmly that an empty mail held nothing to file, and leaves the row a mailed one leaves', async () => {
    const { status, body, mock } = await upload(eml({ text: '' }))

    expect(status).toBe(200)
    expect(body.data).toEqual({ inbox_item_id: null, inbox_item_ids: [], pending_operation_ids: [], nothing_to_file: true, already_had: false, truncated: 0 })
    expect(uploadAndExtract).not.toHaveBeenCalled()
    const [row] = mock.payloads('invoice_inbox_items', 'insert') as Array<Record<string, unknown>>
    expect(row).toMatchObject({
      status: 'error',
      source: 'upload',
      user_id: PERSON,
      channel_context: { intake_source: 'upload' },
      error_message: 'Email had no attachments',
    })
  })

  it('refuses a mail over the limit the intake address has for a whole mail, before reading it', async () => {
    const mock = db()
    const big = new File(['From: a@b.example\r\n\r\nx'], 'stor.eml', { type: 'message/rfc822' })
    Object.defineProperty(big, 'size', { value: MAX_RAW_EMAIL_BYTES + 1 })
    const form = { get: () => big } as unknown as FormData
    const request = new Request('http://localhost:3000/upload', { method: 'POST' })
    vi.spyOn(request, 'formData').mockResolvedValue(form)

    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(
      await route.handler(request, ctxFor(mock.supabase)),
    )
    expect(status).toBe(400)
    expect(body.error.code).toBe('INBOX_UPLOAD_TOO_LARGE')
    expect(body.error.message).toBe('Mejlet är för stort. Maxstorlek är 40 MB.')
    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(mock.tables()).toEqual([])
  })

  it("refuses an attachment over the inbox's own limit, as for a mailed one", async () => {
    const content = eml({ attachment: { name: 'stor.pdf', type: 'application/pdf', bytes: new Uint8Array(MAX_FILE_SIZE + 1) } })
    const { status, body, mock } = await upload(content)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ inbox_item_id: null, nothing_to_file: true })
    expect(uploadAndExtract).not.toHaveBeenCalled()
    const [row] = mock.payloads('invoice_inbox_items', 'insert') as Array<Record<string, unknown>>
    expect(row).toMatchObject({ status: 'error', source: 'upload', resend_attachment_id: '0', error_message: 'Bilagan är för stor' })
  })

  it('refuses an SIE file in the mail calmly, pointing to Import och flytt, and stages nothing as the person', async () => {
    const sie = ['#FLAGGA 0', '#PROGRAM "Kassan" "1.0"', '#FORMAT PC8', '#GEN 20260310', '#SIETYP 4', '#VER "Z" "1" 20260310 "Dagskassa"', '{', '#TRANS 1910 {} 1250.00', '#TRANS 3001 {} -1250.00', '}'].join('\r\n')
    const content = eml({ text: 'Dagens kassa.', attachment: { name: 'kassa.si', type: 'application/octet-stream', bytes: new TextEncoder().encode(sie) } })
    const { status, body, mock } = await upload(content)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ inbox_item_id: null, pending_operation_ids: [], nothing_to_file: true })
    const [row] = mock.payloads('invoice_inbox_items', 'insert') as Array<Record<string, unknown>>
    expect(row).toMatchObject({
      status: 'error',
      source: 'upload',
      resend_attachment_id: '0',
      error_message: 'SIE-filen lästes inte in. Läs in den under Bokföring > Import och flytt > SIE-fil.',
    })
    // No proposal, no transient "send it again" row: the person's client never writes a system proposal.
    expect(row.raw_email_payload).not.toHaveProperty('transient')
    expect(mock.tables()).not.toContain('pending_operations')
    const received = vi.mocked(appendProcessingHistory).mock.calls.map(([e]) => e).find((e) => e.eventType === 'InboundMailReceived')
    expect(received?.payload).toMatchObject({ attachments: [{ id: '0', outcome: 'rejected', reason: 'sie_refused' }] })
  })

  it('answers the day quota with when it takes mail again, before reading the mail', async () => {
    vi.mocked(checkInboxUploadRateLimit)
      .mockResolvedValueOnce({ ok: false, scope: 'day', retryAfterSec: 3600 })
    const mock = db()
    const response = await route.handler(uploadRequest(new File([eml({ text: RECEIPT_TEXT })], 'kvitto.eml', { type: 'message/rfc822' })), ctxFor(mock.supabase))

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('3600')
    expect(await response.json()).toMatchObject({ error: { code: 'RATE_LIMITED' }, retry_after: 3600 })
    expect(simpleParser).not.toHaveBeenCalled()
  })

  it('says how many parts a mail with too many went unread', async () => {
    const pdfs = Array.from({ length: 25 }, (_, i) => [
      '--B',
      `Content-Type: application/pdf; name="f${i}.pdf"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="f${i}.pdf"`,
      '',
      Buffer.from(`%PDF-1.4 faktura ${i}`).toString('base64'),
    ]).flat()
    const content = [
      'From: billing@supplier.example',
      'Subject: Fakturor',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="B"',
      '',
      ...pdfs,
      '--B--',
      '',
    ].join('\r\n')
    const { status, body } = await upload(content)

    expect(status).toBe(200)
    expect(uploadAndExtract).toHaveBeenCalledTimes(20)
    expect(body.data).toMatchObject({ nothing_to_file: false, truncated: 5 })
  })

  it('hands the mail back over the minute quota as a 429 the browser waits out', async () => {
    // Refused before the form or the mail is read: an over-quota request costs no parsing.
    vi.mocked(checkInboxUploadRateLimit).mockResolvedValueOnce({ ok: false, scope: 'minute', retryAfterSec: 12 })
    const { status, body } = await upload(eml({ text: RECEIPT_TEXT }))

    expect(status).toBe(429)
    expect(body.error?.code).toBe('RATE_LIMITED')
    expect(simpleParser).not.toHaveBeenCalled()
    expect(uploadAndExtract).not.toHaveBeenCalled()
    expect(checkInboxUploadRateLimit).toHaveBeenCalledTimes(1)
  })
})
