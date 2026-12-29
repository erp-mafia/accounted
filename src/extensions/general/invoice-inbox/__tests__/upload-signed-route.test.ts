import { describe, it, expect, vi, beforeEach } from 'vitest'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse, testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'
import { getErrorEntry } from '@/lib/errors/structured-errors'

// The two Storage primitives are the seam: the routes must hand the RAW
// signed URL out, and hand the reservation back with the inbox's own
// options. Everything after archival is processArchivedDocument, mocked so
// this file asserts the hand-off, not the extraction pipeline (covered by
// upload-page-count-gate / sandbox-skip-extraction).
vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: vi.fn(),
  createPendingDocumentUpload: vi.fn(),
  completePendingDocumentUpload: vi.fn(),
  readPendingDocumentUpload: vi.fn(),
  removePendingDocumentUpload: vi.fn(),
  linkToJournalEntry: vi.fn(),
}))

// A saved mail is filed through the mail doors' function: mocked here, so this
// file asserts what the signed path hands it (saved-mail tests cover the rest).
vi.mock('@/extensions/general/invoice-inbox/lib/file-received-mail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/extensions/general/invoice-inbox/lib/file-received-mail')>()),
  fileReceivedMail: vi.fn(),
}))

vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/extensions/general/invoice-inbox/lib/upload-and-extract')
  >()
  return { ...actual, processArchivedDocument: vi.fn() }
})

vi.mock('@/lib/rate-limits/inbox', () => ({
  checkInboxUploadRateLimit: vi.fn(),
}))

import {
  createPendingDocumentUpload,
  completePendingDocumentUpload,
  readPendingDocumentUpload,
  removePendingDocumentUpload,
} from '@/lib/core/documents/document-service'
import { fileReceivedMail } from '@/extensions/general/invoice-inbox/lib/file-received-mail'
import { processArchivedDocument } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'

function findRoute(method: string, path: string) {
  return testRoutes(invoiceInboxExtension).find(
    (r) => r.method === method && r.path === path,
  )!
}

const createRoute = findRoute('POST', '/upload/create')
const completeRoute = findRoute('POST', '/upload/complete')

const UPLOAD_ID = '33333333-3333-4333-8333-333333333333'
const RAW_SIGNED_URL =
  'https://proj.supabase.co/storage/v1/object/upload/sign/documents/documents/company-1/user-1/pending/x.pdf?token=signed'

function buildCtx(supabase: unknown): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'invoice-inbox',
    requestId: 'req_test',
    supabase: supabase as ExtensionContext['supabase'],
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ExtensionContext['log'],
    services: {},
  } as unknown as ExtensionContext
}

function createBody(overrides: Record<string, unknown> = {}) {
  return {
    file_name: 'faktura.pdf',
    mime_type: 'application/pdf',
    size_bytes: 6 * 1024 * 1024,
    ...overrides,
  }
}

function completeBody(overrides: Record<string, unknown> = {}) {
  return {
    upload_id: UPLOAD_ID,
    file_name: 'faktura.pdf',
    mime_type: 'application/pdf',
    ...overrides,
  }
}

type Envelope = { error: { code: string; message: string; message_en?: string } }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: true })
  vi.mocked(createPendingDocumentUpload).mockResolvedValue({
    uploadId: UPLOAD_ID,
    signedUrl: RAW_SIGNED_URL,
    expiresAt: '2026-08-28T12:00:00.000Z',
  })
})

describe('POST /upload/create (signed direct-to-storage upload)', () => {

  it('returns 400 on an invalid body', async () => {
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', { method: 'POST', body: { file_name: 'x.pdf' } }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<{ type: string }>(res)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
    expect(createPendingDocumentUpload).not.toHaveBeenCalled()
  })

  it('refuses a MIME type the inbox does not accept', async () => {
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', { method: 'POST', body: createBody({ mime_type: 'text/html' }) }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('INBOX_UPLOAD_UNSUPPORTED_TYPE')
    expect(createPendingDocumentUpload).not.toHaveBeenCalled()
  })

  it('reads a file the browser gave no type by its name (a HEIC), as /upload does', async () => {
    const mock = createQueuedMockSupabase()
    const send = async (file_name: string) =>
      createRoute.handler(
        createMockRequest('/upload/create', { method: 'POST', body: createBody({ file_name, mime_type: '' }) }),
        buildCtx(mock.supabase),
      )
    expect((await send('IMG_7484.HEIC')).status).toBe(200)
    expect((await send('avtal.docx')).status).toBe(400)
    const { status, body } = await parseJsonResponse<Envelope>(await send('avtal.pages'))
    expect(status).toBe(400)
    expect(body.error.message).toContain('Filtypen stöds inte: okänd.')
    expect(createPendingDocumentUpload).toHaveBeenCalledTimes(1)
  })

  it('refuses a file over the inbox ceiling before minting a URL', async () => {
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', { method: 'POST', body: createBody({ size_bytes: 10 * 1024 * 1024 + 1 }) }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('INBOX_UPLOAD_TOO_LARGE')
    expect(body.error.message).toContain('10 MB')
    expect(createPendingDocumentUpload).not.toHaveBeenCalled()
  })

  it('is rate-limited like /upload and mints nothing when limited', async () => {
    vi.mocked(checkInboxUploadRateLimit).mockResolvedValueOnce({
      ok: false,
      scope: 'minute',
      retryAfterSec: 42,
    })
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', { method: 'POST', body: createBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope & { retry_after: number }>(res)
    expect(status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('42')
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(checkInboxUploadRateLimit).toHaveBeenCalledWith(mock.supabase, 'company-1')
    expect(createPendingDocumentUpload).not.toHaveBeenCalled()
  })

  it('reserves a company-scoped upload with the user client and returns the RAW signed URL', async () => {
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', { method: 'POST', body: createBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<{
      data: { upload_id: string; upload_url: string; expires_at: string }
    }>(res)

    expect(status).toBe(200)
    expect(createPendingDocumentUpload).toHaveBeenCalledTimes(1)
    const [client, companyId, userId, uploadId, fileName] =
      vi.mocked(createPendingDocumentUpload).mock.calls[0]
    // The user-scoped client: storage RLS decides whether this member may
    // write under the company prefix. A fresh UUID per reservation.
    expect(client).toBe(mock.supabase)
    expect(companyId).toBe('company-1')
    expect(userId).toBe('user-1')
    expect(uploadId).toMatch(/^[0-9a-f-]{36}$/)
    expect(fileName).toBe('faktura.pdf')
    // Never the /api/storage proxy: it buffers the body in a function.
    expect(body.data.upload_url).toBe(RAW_SIGNED_URL)
    expect(body.data.upload_url).not.toContain('/api/storage/')
    expect(body.data.upload_id).toBe(UPLOAD_ID)
    expect(body.data.expires_at).toBe('2026-08-28T12:00:00.000Z')
  })

  it('maps a reservation failure to the Swedish registry copy, never the raw message', async () => {
    vi.mocked(createPendingDocumentUpload).mockRejectedValueOnce(
      new Error('Failed to create document upload URL: bucket exploded'),
    )
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', { method: 'POST', body: createBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)
    expect(status).toBe(500)
    expect(body.error.code).toBe('INBOX_UPLOAD_FAILED')
    expect(body.error.message).toBe('Uppladdningen misslyckades. Försök igen.')
    expect(body.error.message_en).not.toContain('bucket exploded')
  })
})

describe('POST /upload/complete (signed direct-to-storage upload)', () => {
  const archived = { id: UPLOAD_ID, file_name: 'faktura.pdf', mime_type: 'application/pdf' }
  const pipelineResult = {
    document_id: UPLOAD_ID,
    inbox_item_id: 'inbox-1',
    status: 'processing',
    extracted_data: null,
    matched_supplier_id: null,
    matched_transaction_id: null,
    extraction_skipped: false,
    skip_reason: null,
    page_count: 3,
  }

  it('returns 400 when upload_id is not a UUID', async () => {
    const mock = createQueuedMockSupabase()
    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody({ upload_id: 'not-a-uuid' }) }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<{ type: string }>(res)
    expect(status).toBe(400)
    expect(body.type).toBe('validation_error')
    expect(completePendingDocumentUpload).not.toHaveBeenCalled()
  })

  it('refuses a MIME type the inbox does not accept', async () => {
    const mock = createQueuedMockSupabase()
    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody({ mime_type: 'text/html' }) }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('INBOX_UPLOAD_UNSUPPORTED_TYPE')
    expect(completePendingDocumentUpload).not.toHaveBeenCalled()
  })

  it('archives through the reservation and joins the multipart pipeline (deferred extraction)', async () => {
    const buffer = new TextEncoder().encode('%PDF-1.4\n').buffer as ArrayBuffer
    vi.mocked(completePendingDocumentUpload).mockResolvedValueOnce({
      document: archived as never,
      buffer,
    })
    vi.mocked(processArchivedDocument).mockResolvedValueOnce(pipelineResult as never)
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null }) // no inbox item yet for this document

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<{ data: typeof pipelineResult }>(res)

    expect(status).toBe(200)
    expect(body.data).toEqual({ ...pipelineResult, place: { kind: 'inbox', voucher: null, href: '/e/general/invoice-inbox' } })

    // The complete step never spends rate-limit quota: create already did.
    expect(checkInboxUploadRateLimit).not.toHaveBeenCalled()

    expect(completePendingDocumentUpload).toHaveBeenCalledWith(
      mock.supabase,
      'company-1',
      'user-1',
      UPLOAD_ID,
      'faktura.pdf',
      'application/pdf',
      undefined,
      { extractionOwner: 'invoice-inbox', uploadSource: 'file_upload', dedupeByContent: true },
    )
    expect(processArchivedDocument).toHaveBeenCalledWith(
      mock.supabase,
      'user-1',
      'company-1',
      archived,
      { name: 'faktura.pdf', buffer, type: 'application/pdf' },
      'upload',
      undefined,
      null,
      { deferExtraction: true },
    )
  })

  it('hands on a file the browser gave no type as the type its name says', async () => {
    vi.mocked(completePendingDocumentUpload).mockResolvedValueOnce({ document: archived as never, buffer: new ArrayBuffer(8) })
    vi.mocked(processArchivedDocument).mockResolvedValueOnce(pipelineResult as never)
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null }) // no inbox item yet for this document

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody({ file_name: 'IMG_7484.HEIC', mime_type: '' }) }),
      buildCtx(mock.supabase),
    )
    expect(res.status).toBe(200)
    expect(vi.mocked(completePendingDocumentUpload).mock.calls[0].slice(4, 6)).toEqual(['IMG_7484.HEIC', 'image/heic'])
  })

  it('is idempotent: a second complete returns the inbox item that already exists', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({
      data: {
        id: 'inbox-1',
        status: 'received',
        extracted_data: { totals: { total: 125 } },
        matched_supplier_id: 'sup-1',
        matched_transaction_id: null,
        extraction_skipped: false,
      },
    })

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

    expect(status).toBe(200)
    expect(body.data).toEqual({
      document_id: UPLOAD_ID,
      inbox_item_id: 'inbox-1',
      status: 'received',
      extracted_data: { totals: { total: 125 } },
      matched_supplier_id: 'sup-1',
      matched_transaction_id: null,
      extraction_skipped: false,
      skip_reason: null,
      page_count: null,
      already_completed: true,
      place: { kind: 'inbox', voucher: null, href: '/e/general/invoice-inbox' },
    })
    expect(completePendingDocumentUpload).not.toHaveBeenCalled()
    expect(processArchivedDocument).not.toHaveBeenCalled()
  })

  it('maps a viewer-role RLS denial on the document insert to 403 in Swedish', async () => {
    vi.mocked(completePendingDocumentUpload).mockRejectedValueOnce(
      Object.assign(
        new Error(
          'Failed to create document record: new row violates row-level security policy for table "document_attachments"',
        ),
        { code: '42501' },
      ),
    )
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null })

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)

    expect(status).toBe(403)
    expect(body.error.code).toBe('INBOX_UPLOAD_NOT_PERMITTED')
    expect(body.error.message).toContain('behörighet')
    expect(body.error.message).not.toContain('row-level')
    expect(processArchivedDocument).not.toHaveBeenCalled()
  })

  it('maps an expired or never-written reservation to 404 in Swedish', async () => {
    vi.mocked(completePendingDocumentUpload).mockRejectedValueOnce(
      Object.assign(
        new Error('Document upload was not found or has expired. Create a new upload URL and try again.'),
        { code: 'DOCUMENT_UPLOAD_NOT_FOUND' },
      ),
    )
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null })

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)

    expect(status).toBe(404)
    expect(body.error.code).toBe('DOCUMENT_UPLOAD_NOT_FOUND')
    expect(body.error.message).toContain('Ladda upp filen igen')
  })

  it("answers 400 in the registry's words on content that is no document, never in the service's own", async () => {
    vi.mocked(completePendingDocumentUpload).mockRejectedValueOnce(
      Object.assign(
        new Error(
          'Filinnehållet kunde inte verifieras som application/pdf. Filen verkar vara skadad eller inte en riktig binärfil: ' +
            'vid uppladdning via API, kontrollera att file_content_base64 är base64-kodade råbytes, inte en textrepresentation.',
        ),
        { code: 'DOC_UPLOAD_INVALID_CONTENT' },
      ),
    )
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null })

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_INVALID_CONTENT')
    expect(body.error.message).toBe(getErrorEntry('DOC_UPLOAD_INVALID_CONTENT')!.message_sv)
    expect(body.error.message).toContain('spara den som PDF, JPG eller PNG')
    expect(body.error.message_en).toContain('could not be read')
    expect(JSON.stringify(body)).not.toContain('file_content_base64')
    expect(processArchivedDocument).not.toHaveBeenCalled()
  })

  it('answers 400 with registry copy when the PUT left an empty object', async () => {
    vi.mocked(completePendingDocumentUpload).mockRejectedValueOnce(
      Object.assign(new Error('Uploaded file is empty'), { code: 'DOC_UPLOAD_EMPTY' }),
    )
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null })

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_EMPTY')
    expect(body.error.message).toBe('Filen är tom. Ladda upp filen igen.')
  })

  it('replaces an internal English failure with the registry copy', async () => {
    vi.mocked(completePendingDocumentUpload).mockRejectedValueOnce(
      new Error('Failed to finalize document upload: move failed'),
    )
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: null })

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody() }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)

    expect(status).toBe(500)
    expect(body.error.code).toBe('INBOX_UPLOAD_FAILED')
    expect(body.error.message).toBe('Uppladdningen misslyckades. Försök igen.')
    expect(body.error.message_en).not.toContain('move failed')
  })
})

// A saved mail over the platform's body limit (4.5 MB) cannot be a multipart
// POST: the browser puts it in Storage through the same signed URL a large
// PDF takes, and completion reads it back and files it as the mail it is.
describe('a saved mail (.eml) over the platform body limit, through the signed upload', () => {
  const EML = [
    'From: Leverantoren <no-reply@leverantor.example>',
    'To: anna@company.example',
    'Subject: Faktura 1001',
    'Message-ID: <m1@leverantor.example>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Se bifogad faktura.',
    '',
  ].join('\r\n')
  const emlBytes = () => new TextEncoder().encode(EML).buffer as ArrayBuffer

  it('mints a URL for a saved mail up to the intake address limit, above the 10 MB file limit', async () => {
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', {
        method: 'POST',
        body: createBody({ file_name: 'kvitto.eml', mime_type: 'message/rfc822', size_bytes: 20 * 1024 * 1024 }),
      }),
      buildCtx(mock.supabase),
    )
    expect(res.status).toBe(200)
    expect(createPendingDocumentUpload).toHaveBeenCalledTimes(1)
    // The quota is charged here, once for the upload.
    expect(checkInboxUploadRateLimit).toHaveBeenCalledTimes(1)
  })

  it('refuses a saved mail over the intake address limit before minting a URL, naming the limit', async () => {
    const mock = createQueuedMockSupabase()
    const res = await createRoute.handler(
      createMockRequest('/upload/create', {
        method: 'POST',
        body: createBody({ file_name: 'kvitto.eml', mime_type: 'message/rfc822', size_bytes: 41 * 1024 * 1024 }),
      }),
      buildCtx(mock.supabase),
    )
    const { body } = await parseJsonResponse<Envelope>(res)
    expect(body.error.code).toBe('INBOX_UPLOAD_TOO_LARGE')
    expect(body.error.message).toBe('Mejlet är för stort. Maxstorlek är 40 MB.')
    expect(createPendingDocumentUpload).not.toHaveBeenCalled()
  })

  it('reads the mail back, files it as the person, answers as the multipart upload does and removes the pending object', async () => {
    vi.mocked(readPendingDocumentUpload).mockResolvedValueOnce(emlBytes())
    vi.mocked(fileReceivedMail).mockResolvedValueOnce({
      handedBack: false,
      filings: [{ companyId: 'company-1', processed: 1, reason: 'email_body', inbox_item_id: 'inbox-1', attachments: [] }],
    })
    const mock = createQueuedMockSupabase()

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody({ file_name: 'kvitto.eml', mime_type: 'message/rfc822' }) }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

    expect(status).toBe(200)
    expect(body.data).toEqual({ inbox_item_id: 'inbox-1', inbox_item_ids: ['inbox-1'], pending_operation_ids: [], nothing_to_file: false, already_had: false, truncated: 0 })
    expect(readPendingDocumentUpload).toHaveBeenCalledWith('company-1', 'user-1', UPLOAD_ID, 'kvitto.eml')
    expect(fileReceivedMail).toHaveBeenCalledWith(
      mock.supabase,
      expect.objectContaining({
        door: expect.objectContaining({ arrivalSource: 'upload' }),
        quotaAlreadyCharged: true,
        deferExtraction: true,
      }),
    )
    expect(removePendingDocumentUpload).toHaveBeenCalledWith('company-1', 'user-1', UPLOAD_ID, 'kvitto.eml')
    // Never archived as one document, never the single-file pipeline.
    expect(completePendingDocumentUpload).not.toHaveBeenCalled()
    expect(processArchivedDocument).not.toHaveBeenCalled()
    expect(checkInboxUploadRateLimit).not.toHaveBeenCalled()
  })

  it('measures the stored object again and refuses one over the limit, removing it', async () => {
    vi.mocked(readPendingDocumentUpload).mockResolvedValueOnce(new ArrayBuffer(41 * 1024 * 1024))
    const mock = createQueuedMockSupabase()

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody({ file_name: 'kvitto.eml', mime_type: 'message/rfc822' }) }),
      buildCtx(mock.supabase),
    )
    const { body } = await parseJsonResponse<Envelope>(res)
    expect(body.error.code).toBe('INBOX_UPLOAD_TOO_LARGE')
    expect(fileReceivedMail).not.toHaveBeenCalled()
    expect(removePendingDocumentUpload).toHaveBeenCalledTimes(1)
  })

  it('removes the pending object even when filing throws', async () => {
    vi.mocked(readPendingDocumentUpload).mockResolvedValueOnce(emlBytes())
    vi.mocked(fileReceivedMail).mockRejectedValueOnce(new Error('database unavailable'))
    const mock = createQueuedMockSupabase()

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody({ file_name: 'kvitto.eml', mime_type: 'message/rfc822' }) }),
      buildCtx(mock.supabase),
    )
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(removePendingDocumentUpload).toHaveBeenCalledWith('company-1', 'user-1', UPLOAD_ID, 'kvitto.eml')
  })

  it('maps a pending object that is gone to 404 in Swedish', async () => {
    vi.mocked(readPendingDocumentUpload).mockRejectedValueOnce(
      Object.assign(new Error('Document upload was not found or has expired.'), { code: 'DOCUMENT_UPLOAD_NOT_FOUND' }),
    )
    const mock = createQueuedMockSupabase()

    const res = await completeRoute.handler(
      createMockRequest('/upload/complete', { method: 'POST', body: completeBody({ file_name: 'kvitto.eml', mime_type: 'message/rfc822' }) }),
      buildCtx(mock.supabase),
    )
    const { status, body } = await parseJsonResponse<Envelope>(res)
    expect(status).toBe(404)
    expect(body.error.code).toBe('DOCUMENT_UPLOAD_NOT_FOUND')
    expect(fileReceivedMail).not.toHaveBeenCalled()
  })
})
