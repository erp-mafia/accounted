import { describe, it, expect, vi, beforeEach } from 'vitest'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { parseJsonResponse, testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('@/lib/core/documents/document-service', () => ({
  uploadDocument: vi.fn(),
  createPendingDocumentUpload: vi.fn(),
  completePendingDocumentUpload: vi.fn(),
  linkToJournalEntry: vi.fn(),
}))

vi.mock('@/extensions/general/invoice-inbox/lib/upload-and-extract', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/extensions/general/invoice-inbox/lib/upload-and-extract')
  >()
  return { ...actual, uploadAndExtract: vi.fn() }
})

vi.mock('@/lib/rate-limits/inbox', () => ({
  checkInboxUploadRateLimit: vi.fn(),
}))

import { uploadAndExtract } from '@/extensions/general/invoice-inbox/lib/upload-and-extract'
import { checkInboxUploadRateLimit } from '@/lib/rate-limits/inbox'

const uploadRoute = testRoutes(invoiceInboxExtension).find(
  (r) => r.method === 'POST' && r.path === '/upload',
)!

function buildCtx(): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'invoice-inbox',
    requestId: 'req_test',
    supabase: {} as ExtensionContext['supabase'],
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ExtensionContext['log'],
    services: {},
  } as unknown as ExtensionContext
}

type Envelope = { error: { code: string } }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkInboxUploadRateLimit).mockResolvedValue({ ok: true })
})

describe('POST /upload with a body that is not readable multipart', () => {
  it.each([
    ['no boundary in the content type', 'multipart/form-data', 'not a form'],
    ['a body cut off before its closing boundary', 'multipart/form-data; boundary=x', '--x\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF'],
  ])('answers 400 INBOX_UPLOAD_NO_FILE for %s, and reads no file', async (_label, contentType, body) => {
    const request = new Request('http://localhost:3000/upload', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    })
    // The fault this guards: formData() throws on such a body.
    await expect(request.clone().formData()).rejects.toThrow()

    const response = await uploadRoute.handler(request, buildCtx())
    const { status, body: json } = await parseJsonResponse<Envelope>(response)

    expect(status).toBe(400)
    expect(json.error.code).toBe('INBOX_UPLOAD_NO_FILE')
    expect(uploadAndExtract).not.toHaveBeenCalled()
  })
})
