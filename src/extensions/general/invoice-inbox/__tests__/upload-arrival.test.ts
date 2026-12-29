import { describe, it, expect, vi, beforeEach } from 'vitest'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { createMockRequest, createTableMockSupabase, parseJsonResponse, testRoutes, type TableMockResolver } from '@/tests/helpers'
import { receiptImage } from '@/tests/fixtures/receipt-images'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: vi.fn(),
  createPendingDocumentUpload: vi.fn(),
  completePendingDocumentUpload: vi.fn(),
  linkToJournalEntry: vi.fn(),
}))
vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/extensions/general/invoice-inbox/lib/upload-and-extract')>()
  return { ...actual, processArchivedDocument: vi.fn(), uploadAndExtract: vi.fn() }
})
vi.mock('@/lib/rate-limits/inbox', () => ({ checkInboxUploadRateLimit: vi.fn().mockResolvedValue({ ok: true }) }))

import { completePendingDocumentUpload } from '@/lib/core/documents/document-service'
import { processArchivedDocument, uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const DOC = '33333333-3333-4333-8333-333333333333'
const ITEM = '44444444-4444-4444-8444-444444444444'
const STORAGE_PATH = `documents/${COMPANY}/${USER}/1_kvitto.pdf`

const route = (path: string) => testRoutes(invoiceInboxExtension).find((r) => r.method === 'POST' && r.path === path)!

function ctx(supabase: unknown): ExtensionContext {
  return {
    userId: USER,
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

const arrivals: TableMockResolver = (calls) => {
  const upsert = calls.find((c) => c.method === 'upsert')
  if (upsert) return { data: [{ ...(upsert.args[0] as Record<string, unknown>), created_at: '2026-10-15T08:00:00Z' }] }
  return { data: null }
}

function db(overrides: Record<string, unknown> = {}) {
  return createTableMockSupabase({
    invoice_inbox_items: { data: null },
    document_attachments: {
      data: { id: DOC, storage_path: STORAGE_PATH, sha256_hash: 'c'.repeat(64), mime_type: 'application/pdf', file_size_bytes: 2048, file_name: 'kvitto.pdf' },
    },
    arrivals,
    arrival_outputs: { data: null },
    ...overrides,
  } as never)
}

const RESULT = { document_id: DOC, inbox_item_id: ITEM, status: 'processing', extracted_data: null }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(uploadAndExtract).mockResolvedValue(RESULT as never)
  vi.mocked(processArchivedDocument).mockResolvedValue(RESULT as never)
  vi.mocked(completePendingDocumentUpload).mockResolvedValue({
    document: { id: DOC, mime_type: 'application/pdf' },
    buffer: new TextEncoder().encode('%PDF-1.4').buffer,
  } as never)
})

function multipart(file = new File([new TextEncoder().encode('%PDF-1.4')], 'kvitto.pdf', { type: 'application/pdf' })) {
  const form = new FormData()
  form.append('file', file)
  return new Request('http://localhost/upload', { method: 'POST', body: form })
}

describe('upload doors record an arrival', () => {
  it('POST /upload: the uploaded document is its own original, linked with its inbox item', async () => {
    const mock = db()
    const res = await route('/upload').handler(multipart(), ctx(mock.supabase))
    const { status, body } = await parseJsonResponse<{ data: typeof RESULT }>(res)
    expect(status).toBe(200)
    // A new file is in the inbox: the answer carries where it opens (the workspace outside the new page's rollout).
    expect(body.data).toEqual({ ...RESULT, place: { kind: 'inbox', voucher: null, href: '/e/general/invoice-inbox' } })

    const [arrival] = mock.payloads('arrivals', 'upsert') as Array<Record<string, unknown>>
    expect(arrival).toMatchObject({
      company_id: COMPANY,
      source: 'upload',
      source_ref: DOC,
      original_path: STORAGE_PATH,
      original_sha256: 'c'.repeat(64),
      fetched_by: { type: 'user', user_id: USER },
    })
    const outputs = mock.payloads('arrival_outputs', 'upsert') as Array<Record<string, unknown>>
    expect(outputs.map((o) => [o.output_kind, o.output_id])).toEqual([
      ['document', DOC],
      ['inbox_item', ITEM],
    ])
  })

  it('POST /upload/complete: the direct upload records the same arrival', async () => {
    const mock = db()
    const res = await route('/upload/complete').handler(
      createMockRequest('/upload/complete', { method: 'POST', body: { upload_id: DOC, file_name: 'kvitto.pdf', mime_type: 'application/pdf' } }),
      ctx(mock.supabase),
    )
    expect(res.status).toBe(200)
    const [arrival] = mock.payloads('arrivals', 'upsert') as Array<Record<string, unknown>>
    expect(arrival).toMatchObject({ source: 'upload', source_ref: DOC, original_path: STORAGE_PATH })
  })

  it('answers the upload as before when the arrival cannot be recorded', async () => {
    const mock = db({ arrivals: { data: null, error: { message: 'permission denied for table arrivals' } } })
    const res = await route('/upload').handler(multipart(), ctx(mock.supabase))
    const { status, body } = await parseJsonResponse<{ data: typeof RESULT }>(res)
    expect(status).toBe(200)
    // A new file is in the inbox: the answer carries where it opens (the workspace outside the new page's rollout).
    expect(body.data).toEqual({ ...RESULT, place: { kind: 'inbox', voucher: null, href: '/e/general/invoice-inbox' } })
  })
})

describe('POST /upload: the type is what the bytes show', () => {
  it.each([
    ['a photo called application/pdf', new File([receiptImage('jpeg')], 'kvitto.pdf', { type: 'application/pdf' }), 'image/jpeg'],
    ['a PDF called image/pdf', new File(['%PDF-1.4'], 'kvitto.pdf', { type: 'image/pdf' }), 'application/pdf'],
  ])('hands %s on as what it is', async (_what, file, type) => {
    const res = await route('/upload').handler(multipart(file), ctx(db().supabase))
    expect(res.status).toBe(200)
    expect(vi.mocked(uploadAndExtract).mock.calls.map(([, , , handed]) => handed.type)).toEqual([type])
  })

  it('refuses a web page, also one called a picture that mentions the PDF marker', async () => {
    for (const type of ['text/html', 'image/pdf']) {
      const res = await route('/upload').handler(multipart(new File(['<html>%PDF-1.4</html>'], 'kvitto.pdf', { type })), ctx(db().supabase))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
      expect([status, body.error.code]).toEqual([400, 'INBOX_UPLOAD_UNSUPPORTED_TYPE'])
    }
    expect(uploadAndExtract).not.toHaveBeenCalled()
  })
})

// The multipart door answered every failure 500 INBOX_UPLOAD_FAILED with the
// thrown message: a file whose bytes are not the type it claims (the
// document service's DOC_UPLOAD_INVALID_CONTENT) read as a fault of ours,
// and an internal failure's own words reached the response. It answers
// through the same mapping as the signed-upload steps.
describe('POST /upload: a refused file is a 400, a fault of ours a 500', () => {
  it("answers a file that is not the type it claims 400 DOC_UPLOAD_INVALID_CONTENT in the registry's Swedish, not logged as an error", async () => {
    vi.mocked(uploadAndExtract).mockRejectedValueOnce(
      Object.assign(
        new Error(
          'Filinnehållet kunde inte verifieras som application/pdf. Filen verkar vara skadad eller inte en riktig binärfil: ' +
            'vid uppladdning via API, kontrollera att file_content_base64 är base64-kodade råbytes, inte en textrepresentation.',
        ),
        { code: 'DOC_UPLOAD_INVALID_CONTENT' },
      ),
    )
    const context = ctx(db().supabase)
    const res = await route('/upload').handler(multipart(), context)
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_INVALID_CONTENT')
    expect(body.error.message).toBe('Filens innehåll kunde inte läsas. Öppna filen, spara den som PDF, JPG eller PNG och ladda upp den igen. Går den inte att öppna är den skadad.')
    expect(context.log.error).not.toHaveBeenCalled()
  })

  it('answers an internal failure 500 INBOX_UPLOAD_FAILED with the registry copy and logs it as an error', async () => {
    const failure = new Error('Failed to create inbox item: connection reset')
    vi.mocked(uploadAndExtract).mockRejectedValueOnce(failure)
    const context = ctx(db().supabase)
    const res = await route('/upload').handler(multipart(), context)
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string; message_en: string } }>(res)
    expect(status).toBe(500)
    expect(body.error.code).toBe('INBOX_UPLOAD_FAILED')
    expect(body.error.message).toBe('Uppladdningen misslyckades. Försök igen.')
    expect(body.error.message_en).not.toContain('connection reset')
    expect(context.log.error).toHaveBeenCalledWith('[invoice-inbox/upload] Failed', failure)
  })
})
