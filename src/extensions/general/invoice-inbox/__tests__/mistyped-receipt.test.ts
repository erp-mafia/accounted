/**
 * A receipt whose mail names the wrong type, filed as in production: the mail
 * doors' function, the inbox pipeline and the document archive run for real.
 * Storage, the database, the model and what follows the filing (the bank
 * match, the history) are stand-ins.
 *
 * A photo sent as application/pdf and a PDF sent as image/pdf were refused,
 * and the Inkorg asked the person to send the same file again.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { receiptImage } from '@/tests/fixtures/receipt-images'

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: vi.fn(() => ({
    storage: { getBucket: vi.fn().mockResolvedValue({ data: { id: 'documents' }, error: null }) },
  })),
}))
vi.mock('@/lib/documents/inbox-extraction/mirror-extraction', () => ({ mirrorExtractionToDocument: vi.fn() }))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn().mockResolvedValue('event-id') }))
// No AI entitlement: the synchronous path, no model call.
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: vi.fn().mockResolvedValue(false) }))
vi.mock('@/lib/rate-limits/inbox', () => ({ checkInboxUploadRateLimit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/operations/inbox-bank-match', () => ({ proposeBankMatchForInboxItem: vi.fn() }))
vi.mock('@/lib/documents/queued-inbox-item', () => ({ adoptQueuedInboxItem: vi.fn().mockResolvedValue(null) }))

import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { UNREADABLE_FILE_ERROR } from '@/lib/documents/inbox-error-text'
import type { ReceivedMailAttachment } from '@/lib/intake/received-mail'

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer
const PDF = bytes('%PDF-1.4 faktura')
const WEB_PAGE = bytes('<!DOCTYPE html><html><body>Logga in för att se fakturan</body></html>')
const RECEIPT_TEXT =
  'Kvitto order 4711\nPremium, 12 manader 1 188,00 kr\nMoms 25% 237,60 kr\nTotalt 1 188,00 kr\n' +
  'Betalt med kort som slutar pa 1234 den 20 april 2026\nLeverantoren AB, Gatan 1, 111 11 Stockholm'

interface SentPart {
  name: string
  type: string
  bytes: ArrayBuffer
  inline?: boolean
}

const partsOf = (sent: SentPart[]): ReceivedMailAttachment[] =>
  sent.map((file, i) => ({
    id: `part-${i + 1}`,
    filename: file.name,
    contentType: file.type,
    contentDisposition: file.inline ? 'inline' : 'attachment',
    contentId: file.inline ? `<part-${i + 1}@mail>` : null,
    size: file.bytes.byteLength,
    download: async () => ({ filename: file.name, contentType: file.type, buffer: file.bytes }),
  }))

/** The mail as the mailbox reader hands it over. What reached Storage, the archive and the Inkorg. */
async function fileMail(attachments: ReceivedMailAttachment[], text = 'Se bifogat.') {
  const mock = createTableMockSupabase({
    document_attachments: (calls) => {
      const row = calls.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown> | undefined
      return { data: row ?? null }
    },
    invoice_inbox_items: (calls) => {
      const row = calls.find((c) => c.method === 'insert')?.args[0] as { status: string } | undefined
      if (row) return { data: { id: 'item', status: row.status, matched_supplier_id: null, matched_transaction_id: null } }
      return { data: calls.some((c) => c.method === 'is' || c.method === 'in') ? [] : null }
    },
    company_settings: { data: { is_sandbox: false } },
  })
  const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
  Object.assign(mock.supabase, { storage: { from: vi.fn(() => ({ upload })) } })
  const result = await fileReceivedMail(mock.supabase as unknown as SupabaseClient, {
    mail: {
      provider: 'gmail',
      providerRef: 'msg-1',
      from: 'kvitto@butik.example',
      to: ['anna@company.example'],
      subject: 'Ditt kvitto',
      messageId: '<m1@butik.example>',
      receivedAt: '2026-04-20T10:00:00Z',
      cc: [],
      replyTo: [],
      headers: null,
      text,
      html: null,
      attachments,
      original: null,
    },
    dedupeKey: 'msg-1',
    door: { arrivalSource: 'mailbox', fetchedBy: { type: 'cron', label: 'mailbox-reader' }, historyActor: { type: 'system', id: 'mailbox-reader' } },
    targets: [{ companyId: COMPANY, userId: 'owner-1', inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false }],
  })
  if (result.handedBack) throw new Error('the mail was handed back')
  const rows = mock.payloads('invoice_inbox_items', 'insert') as Array<Record<string, unknown>>
  return {
    stored: upload.mock.calls.map(([, buffer, options]) => ({ buffer, contentType: (options as { contentType: string }).contentType })),
    archived: (mock.payloads('document_attachments', 'insert') as Array<Record<string, unknown>>).map((row) => [row.file_name, row.mime_type]),
    filed: rows.filter((row) => row.document_id),
    errors: rows.filter((row) => row.status === 'error'),
    outcomes: result.filings[0].attachments,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('a receipt whose mail names the wrong type is filed as what it is', () => {
  const JPEG = receiptImage('jpeg')
  it.each<[string, SentPart, string]>([
    ['a photo sent as application/pdf', { name: 'kvitto.pdf', type: 'application/pdf', bytes: JPEG }, 'image/jpeg'],
    ['a PDF sent as image/pdf', { name: 'faktura.pdf', type: 'image/pdf', bytes: PDF }, 'application/pdf'],
    ['a PDF sent as application/PDF with a name parameter', { name: 'faktura.pdf', type: 'application/PDF; name="faktura.pdf"', bytes: PDF }, 'application/pdf'],
    // Small and inline is how a mail carries its sender's logo: neither of these is one.
    ['a small photo inline, sent as application/pdf', { name: 'kvitto.pdf', type: 'application/pdf', bytes: JPEG, inline: true }, 'image/jpeg'],
    ['a small PDF inline, sent as image/pdf', { name: 'faktura.pdf', type: 'image/pdf', bytes: PDF, inline: true }, 'application/pdf'],
    // Its name says what a type that names no file does not: read like one sent as application/pdf.
    ['a Faktura.pdf from a printer, sent as text/plain', { name: 'Faktura_1.pdf', type: 'text/plain', bytes: bytes('\x1b%-12345X@PJL JOB\r\n%PDF-1.4 faktura') }, 'application/pdf'],
  ])('%s', async (_what, sent, shown) => {
    const { stored, archived, filed, errors, outcomes } = await fileMail(partsOf([sent]))

    expect(outcomes).toMatchObject([{ id: 'part-1', outcome: 'filed' }])
    // The bytes are kept as they came, under the type they are.
    expect(stored).toEqual([{ buffer: sent.bytes, contentType: shown }])
    expect(archived).toEqual([[sent.name, shown]])
    expect(filed).toHaveLength(1)
    expect(errors).toEqual([])
  })
})

describe('a small inline picture not sent as a PDF is the sender\'s logo', () => {
  it.each([
    ['logo.png', 'application/octet-stream'],
    ['logo', 'application/octet-stream'],
    ['logo.png', 'application/x-png'],
    ['logo.png', 'application/octetstream'],
  ])('%s sent as %s is set aside, and the text that is the receipt is filed', async (name, type) => {
    const { archived, errors, outcomes } = await fileMail(partsOf([{ name, type, bytes: receiptImage('png'), inline: true }]), RECEIPT_TEXT)

    expect(outcomes).toMatchObject([{ id: 'part-1', outcome: 'ignored', reason: 'signature_image' }])
    expect(archived).toEqual([['mail-Ditt_kvitto.pdf', 'application/pdf']])
    expect(errors).toEqual([])
  })
})

describe('a file whose content is no PDF and no picture is still refused', () => {
  it('says what to do on its own row, is not tried again, and the files after it are filed', async () => {
    const { archived, errors, outcomes } = await fileMail(
      partsOf([
        { name: 'faktura.pdf', type: 'application/pdf', bytes: WEB_PAGE },
        { name: 'kvitto.pdf', type: 'application/pdf', bytes: PDF },
      ]),
    )

    expect(errors).toEqual([expect.objectContaining({ resend_attachment_id: 'part-1', error_message: UNREADABLE_FILE_ERROR })])
    // A later delivery of the mail finds the refusal and does not try the same bytes again.
    expect(errors[0].raw_email_payload).not.toHaveProperty('transient')
    expect(outcomes).toMatchObject([
      { id: 'part-1', outcome: 'rejected', reason: 'unreadable_content', mime: 'application/pdf' },
      { id: 'part-2', outcome: 'filed' },
    ])
    expect(archived).toEqual([['kvitto.pdf', 'application/pdf']])
  })

  it('files the mail by its text when that is the receipt, as beside every other refused file', async () => {
    const { archived, errors } = await fileMail(partsOf([{ name: 'faktura.pdf', type: 'application/pdf', bytes: WEB_PAGE }]), RECEIPT_TEXT)

    expect(errors).toHaveLength(1)
    expect(archived).toEqual([['mail-Ditt_kvitto.pdf', 'application/pdf']])
  })

  it.each<[string, SentPart]>([
    ['a web page that mentions the PDF marker, sent as image/pdf', { name: 'faktura.pdf', type: 'image/pdf', bytes: bytes('<!DOCTYPE html><html>%PDF-1.4</html>') }],
    ['a program sent as image/pdf', { name: 'faktura.pdf', type: 'image/pdf', bytes: bytes('MZ\x00\x03%PDF-1.4') }],
    ['a program sent as a picture', { name: 'kvitto.jpg', type: 'image/jpeg', bytes: bytes('MZ\x00\x03') }],
    ['a drawing with a script in it, sent as image/png', { name: 'kvitto.png', type: 'image/png', bytes: bytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') }],
    ['an archive sent as application/pdf', { name: 'faktura.pdf', type: 'application/pdf', bytes: bytes('PK\x03\x04 faktura') }],
  ])('%s', async (_what, sent) => {
    const { stored, filed, errors, outcomes } = await fileMail(partsOf([sent]))

    expect(outcomes).toMatchObject([{ id: 'part-1', outcome: 'rejected' }])
    expect(stored).toEqual([])
    expect(filed).toEqual([])
    expect(errors).toHaveLength(1)
  })
})

describe("a forwarded mail's files are read the same way", () => {
  const eml = (files: SentPart[]) =>
    bytes(
      [
        'From: Butiken <kvitto@butik.example>',
        'Subject: Ditt kvitto',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="OUTER"',
        '',
        ...files.flatMap((file) => [
          '--OUTER',
          `Content-Type: ${file.type}; name="${file.name}"`,
          'Content-Transfer-Encoding: base64',
          `Content-Disposition: attachment; filename="${file.name}"`,
          '',
          Buffer.from(file.bytes).toString('base64'),
        ]),
        '--OUTER--',
        '',
      ].join('\r\n'),
    )

  it('files a photo sent as application/pdf and a PDF sent as image/pdf, also after a file that cannot be read', async () => {
    const forwarded = eml([
      { name: 'trasig.pdf', type: 'application/pdf', bytes: WEB_PAGE },
      { name: 'kvitto.pdf', type: 'application/pdf', bytes: receiptImage('jpeg') },
      { name: 'faktura.pdf', type: 'image/pdf', bytes: PDF },
      { name: 'Faktura_1.pdf', type: 'text/plain', bytes: bytes('\x1b%-12345X@PJL JOB\r\n%PDF-1.4 faktura') },
    ])
    const { archived, errors, outcomes } = await fileMail(partsOf([{ name: 'vidarebefordrat.eml', type: 'message/rfc822', bytes: forwarded }]))

    expect(outcomes).toMatchObject([
      { id: 'part-1#0', outcome: 'rejected', reason: 'unreadable_content' },
      { id: 'part-1#1', outcome: 'filed' },
      { id: 'part-1#2', outcome: 'filed' },
      { id: 'part-1#3', outcome: 'filed' },
    ])
    expect(errors).toEqual([expect.objectContaining({ resend_attachment_id: 'part-1#0', error_message: UNREADABLE_FILE_ERROR })])
    expect(archived).toEqual([
      ['kvitto.pdf', 'image/jpeg'],
      ['faktura.pdf', 'application/pdf'],
      ['Faktura_1.pdf', 'application/pdf'],
    ])
  })
})
