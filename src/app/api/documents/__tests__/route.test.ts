/**
 * Tests for POST /api/documents (upload to the WORM archive).
 *
 * Covers: 401, 400 (no file, unsupported type, content validation, locked
 * period), 500 on a storage failure, the happy path, and a självfaktura's own
 * document (self_billed_invoice_id) stored onto its registration verifikat.
 * The happy path pins
 * the contract this route has with uploadDocument: the response is the stored
 * row, and document.uploaded subscribers run after the response rather than
 * inside it (they include a model call that measured p50 14 s on production).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRouteParams,
  createQueuedMockSupabase,
  makeDocumentAttachment,
  parseJsonResponse,
} from '@/tests/helpers'

const { supabase, reset, enqueue, findCall, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const uploadDocumentMock = vi.fn()
vi.mock('@/lib/core/documents/document-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/core/documents/document-service')>(
    '@/lib/core/documents/document-service',
  )
  return { ...actual, uploadDocument: (...args: unknown[]) => uploadDocumentMock(...args) }
})

// The service-role Storage client readUploadedFile reads a staged upload with.
const stagedDownload = vi.fn()
const stagedRemove = vi.fn()
vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    createServiceClientNoCookies: () => ({
      storage: { from: () => ({ download: stagedDownload, remove: stagedRemove }) },
    }),
  }
})

import { computeSHA256 } from '@/lib/core/documents/document-service'
import { POST } from '../route'

const JE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LINE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

/** The verifikat the upload names is one of the company's, and so is the line of it. */
const verifikatFound = () => enqueue({ data: { id: JE_ID } })
const lineFound = () => enqueue({ data: { id: LINE_ID } })

function pdf(name = 'kvitto.pdf', type = 'application/pdf'): File {
  return new File([new TextEncoder().encode('%PDF-1.4\nreceipt\n%%EOF\n')], name, { type })
}

function makeRequest(fields: Record<string, string | File>): Request {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, value)
  return new Request('http://localhost/api/documents', { method: 'POST', body: form })
}

describe('POST /api/documents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  })

  it('returns 401 when the caller is not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const res = await POST(makeRequest({ file: pdf() }) as never, createMockRouteParams({}))

    expect(res.status).toBe(401)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('returns 400 when no file is sent', async () => {
    const res = await POST(makeRequest({ upload_source: 'file_upload' }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_NO_FILE')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('returns 400, not 500, when the body is not readable multipart', async () => {
    const unreadable = new Request('http://localhost/api/documents', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' },
      body: 'not a form',
    })
    const res = await POST(unreadable as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('REQUEST_FORM_UNREADABLE')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('returns 400 for a file type the archive does not accept', async () => {
    const program = new File(['MZ\x00\x03'], 'run.exe', { type: 'application/x-msdownload' })
    const res = await POST(makeRequest({ file: program }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_UNSUPPORTED_TYPE')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('accepts a CSV that Windows declares as Excel and stores it as text/csv (crm#268)', async () => {
    uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-csv', file_name: 'export.csv' }))
    const csv = new File([new TextEncoder().encode('datum;belopp\n2026-10-01;100\n')], 'export.csv', {
      type: 'application/vnd.ms-excel',
    })

    const res = await POST(makeRequest({ file: csv }) as never, createMockRouteParams({}))

    expect(res.status).toBe(200)
    const [, , , file] = uploadDocumentMock.mock.calls[0]
    expect(file).toEqual(expect.objectContaining({ name: 'export.csv', type: 'text/csv' }))
  })

  it('returns 400 when the bytes do not match the declared type', async () => {
    uploadDocumentMock.mockRejectedValue(new Error('Filen matchar inte den angivna filtypen'))

    const res = await POST(makeRequest({ file: pdf() }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_INVALID_CONTENT')
  })

  it('returns 400 when the target verifikat sits in a locked period', async () => {
    verifikatFound()
    uploadDocumentMock.mockRejectedValue(new Error('Cannot attach to a locked/closed fiscal period'))

    const res = await POST(makeRequest({ file: pdf(), journal_entry_id: JE_ID }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('DOC_UPLOAD_PERIOD_LOCKED')
  })

  it("returns 404 for a verifikat that is not one of the company's, and stores nothing", async () => {
    enqueue({ data: null })

    const res = await POST(
      makeRequest({ upload_id: '33333333-3333-4333-8333-333333333333', file_name: 'kvitto.pdf', mime_type: 'application/pdf', journal_entry_id: JE_ID }) as never,
      createMockRouteParams({}),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(404)
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
    expect(findCalls('journal_entries', 'eq')).toEqual([
      ['id', JE_ID],
      ['company_id', 'company-1'],
    ])
    // The file staged in Storage is still there for the next attempt.
    expect(stagedDownload).not.toHaveBeenCalled()
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it.each<[string, Record<string, string>, () => void]>([
    ['is not on the verifikat', { journal_entry_id: JE_ID, journal_entry_line_id: LINE_ID }, () => { verifikatFound(); enqueue({ data: null }) }],
    ['comes without its verifikat', { journal_entry_line_id: LINE_ID }, () => {}],
  ])('returns 404 for a line that %s, and stores nothing', async (_label, target, answers) => {
    answers()

    const res = await POST(makeRequest({ file: pdf(), ...target }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
    // The line is looked up on the verifikat that was found, never by its id alone.
    if ('journal_entry_id' in target) {
      expect(findCalls('journal_entry_lines', 'eq')).toEqual([
        ['id', LINE_ID],
        ['journal_entry_id', JE_ID],
      ])
    }
  })

  it('answers 500 and stores nothing when the verifikat cannot be read', async () => {
    enqueue({ data: null, error: { message: 'connection reset' } })

    const res = await POST(makeRequest({ file: pdf(), journal_entry_id: JE_ID }) as never, createMockRouteParams({}))

    expect(res.status).toBe(500)
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  it('returns 500 with a generic code when storage fails, without leaking the raw message', async () => {
    uploadDocumentMock.mockRejectedValue(new Error('Failed to upload document: bucket internals'))

    const res = await POST(makeRequest({ file: pdf() }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(500)
    expect(body.error.code).toBe('DOC_UPLOAD_STORAGE_FAILED')
    expect(JSON.stringify(body)).not.toContain('bucket internals')
  })

  it('stores the file, returns the row, and leaves document.uploaded subscribers for after the response', async () => {
    verifikatFound()
    const stored = makeDocumentAttachment({ id: 'doc-1', file_name: 'kvitto.pdf', journal_entry_id: JE_ID })
    uploadDocumentMock.mockResolvedValue(stored)

    const res = await POST(makeRequest({ file: pdf(), journal_entry_id: JE_ID }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ data: { id: string } }>(res)

    expect(status).toBe(200)
    expect(body.data.id).toBe('doc-1')
    expect(uploadDocumentMock).toHaveBeenCalledOnce()
    const [, userId, companyId, file, metadata] = uploadDocumentMock.mock.calls[0]
    expect(userId).toBe('user-1')
    expect(companyId).toBe('company-1')
    expect(file).toEqual(expect.objectContaining({ name: 'kvitto.pdf', type: 'application/pdf' }))
    expect(metadata).toEqual({
      upload_source: 'file_upload',
      journal_entry_id: JE_ID,
      journal_entry_line_id: undefined,
      linkBasis: { link_basis: 'user_confirmed', link_evidence: null },
      deferUploadedEvent: true,
    })
  })

  it('asks for the content dedupe when the free-floating Arkiv drop sends dedupe_by_content', async () => {
    uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-3' }))

    const res = await POST(makeRequest({ file: pdf(), dedupe_by_content: 'true' }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

    expect(status).toBe(200)
    expect(uploadDocumentMock.mock.calls[0][4]).toEqual(expect.objectContaining({ dedupeByContent: true }))
    expect(body.data.id).toBe('doc-3')
    expect(body.data).not.toHaveProperty('deduplicated')
    expect(body.data).not.toHaveProperty('duplicate_of')
  })

  it('answers the archived document with deduplicated and duplicate_of when the bytes already sit in Underlag', async () => {
    uploadDocumentMock.mockResolvedValue({ ...makeDocumentAttachment({ id: 'doc-old', journal_entry_id: null }), deduplicated: true })
    enqueue({ data: [{ id: 'item-1' }] })

    const res = await POST(makeRequest({ file: pdf(), dedupe_by_content: 'true' }) as never, createMockRouteParams({}))
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: 'doc-old', deduplicated: true, duplicate_of: 'doc-old' })
    expect(uploadDocumentMock).toHaveBeenCalledOnce()
    expect(findCall('invoice_inbox_items', 'eq')).toEqual(['company_id', 'company-1'])
  })

  it('answers the archived document when a verifikat already holds it, without looking for an inbox item', async () => {
    uploadDocumentMock.mockResolvedValue({ ...makeDocumentAttachment({ id: 'doc-booked', journal_entry_id: JE_ID }), deduplicated: true })

    const res = await POST(makeRequest({ file: pdf(), dedupe_by_content: 'true' }) as never, createMockRouteParams({}))
    const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

    expect(body.data).toMatchObject({ id: 'doc-booked', journal_entry_id: JE_ID, deduplicated: true, duplicate_of: 'doc-booked' })
    expect(findCall('invoice_inbox_items', 'select')).toBeUndefined()
    expect(uploadDocumentMock).toHaveBeenCalledOnce()
  })

  it.each([
    ['no inbox item carries it', { data: [] }],
    ['the inbox lookup fails', { error: { message: 'boom' } }],
  ])('stores the upload again when the archived copy reached nothing (%s): Arkiv left it out of Underlag', async (_label, lookup) => {
    uploadDocumentMock
      .mockResolvedValueOnce({ ...makeDocumentAttachment({ id: 'doc-orphan', journal_entry_id: null }), deduplicated: true })
      .mockResolvedValueOnce(makeDocumentAttachment({ id: 'doc-new' }))
    enqueue(lookup)

    const res = await POST(makeRequest({ file: pdf(), dedupe_by_content: 'true' }) as never, createMockRouteParams({}))
    const { body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

    expect(body.data.id).toBe('doc-new')
    expect(body.data).not.toHaveProperty('deduplicated')
    expect(uploadDocumentMock).toHaveBeenCalledTimes(2)
    expect(uploadDocumentMock.mock.calls[0][4]).toEqual(expect.objectContaining({ dedupeByContent: true }))
    expect(uploadDocumentMock.mock.calls[1][4]).not.toHaveProperty('dedupeByContent')
  })

  it.each([
    ['a verifikat', { journal_entry_id: JE_ID }],
    ['a line', { journal_entry_id: JE_ID, journal_entry_line_id: LINE_ID }],
  ])('never dedupes an upload that names %s: the same underlag sits on several verifikat as one copy each', async (_label, target) => {
    verifikatFound()
    lineFound()
    uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-4', journal_entry_id: JE_ID }))

    await POST(makeRequest({ file: pdf(), dedupe_by_content: 'true', ...target }) as never, createMockRouteParams({}))

    expect(uploadDocumentMock.mock.calls[0][4]).not.toHaveProperty('dedupeByContent')
  })

  it('leaves the dedupe off unless asked for, as the verifikat attachment zone and the supplier invoice form upload', async () => {
    uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-5' }))

    await POST(makeRequest({ file: pdf(), upload_source: 'file_upload' }) as never, createMockRouteParams({}))
    await POST(makeRequest({ file: pdf(), dedupe_by_content: 'yes' }) as never, createMockRouteParams({}))

    expect(uploadDocumentMock.mock.calls[0][4]).not.toHaveProperty('dedupeByContent')
    expect(uploadDocumentMock.mock.calls[1][4]).not.toHaveProperty('dedupeByContent')
  })

  it('falls back to file_upload for an upload_source outside the whitelist', async () => {
    uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-2' }))

    await POST(makeRequest({ file: pdf(), upload_source: 'anything-goes' }) as never, createMockRouteParams({}))

    expect(uploadDocumentMock.mock.calls[0][4]).toEqual(
      expect.objectContaining({ upload_source: 'file_upload' }),
    )
  })
  // Over the hosted body cap the browser stages the file in Storage first
  // (POST /api/documents/uploads) and sends a reference instead of the bytes.
  it('archives a file staged in Storage exactly like an inline one', async () => {
    const UPLOAD_ID = '33333333-3333-4333-8333-333333333333'
    const bytes = new TextEncoder().encode('%PDF-1.4\nbig scan\n%%EOF\n')
    stagedDownload.mockResolvedValue({ data: new Blob([bytes]), error: null })
    stagedRemove.mockResolvedValue({ data: [], error: null })
    verifikatFound()
    uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-big', journal_entry_id: JE_ID }))

    const res = await POST(
      makeRequest({ upload_id: UPLOAD_ID, file_name: 'skanning.pdf', mime_type: 'application/pdf', journal_entry_id: JE_ID }) as never,
      createMockRouteParams({}),
    )

    expect(res.status).toBe(200)
    expect(stagedDownload).toHaveBeenCalledWith(`documents/company-1/user-1/pending/${UPLOAD_ID}_skanning.pdf`)
    const [, , , file, metadata] = uploadDocumentMock.mock.calls[0]
    expect(file).toEqual(expect.objectContaining({ name: 'skanning.pdf', type: 'application/pdf' }))
    expect(new Uint8Array(file.buffer)).toEqual(bytes)
    expect(metadata).toEqual(expect.objectContaining({ journal_entry_id: JE_ID }))
  })

  it('returns 404 when the staged file is not in Storage', async () => {
    stagedDownload.mockResolvedValue({ data: null, error: { message: 'Object not found' } })

    const res = await POST(
      makeRequest({ upload_id: '33333333-3333-4333-8333-333333333333', file_name: 'skanning.pdf', mime_type: 'application/pdf' }) as never,
      createMockRouteParams({}),
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(status).toBe(404)
    expect(body.error.code).toBe('DOCUMENT_UPLOAD_NOT_FOUND')
    expect(uploadDocumentMock).not.toHaveBeenCalled()
  })

  // The Underlag upload on a självfaktura (lib/invoices/self-billed-document.ts):
  // the file is the invoice's own document, so it is born on the verifikat the
  // registration posted and Arkiv never files it in the Inkorg.
  describe("a självfaktura's own document (self_billed_invoice_id)", () => {
    const INVOICE_ID = '44444444-4444-4444-8444-444444444444'
    const REGISTRATION = '55555555-5555-4555-8555-555555555555'
    const invoiceRead = (over: Record<string, unknown> = {}) =>
      enqueue({
        data: { id: INVOICE_ID, is_self_billed: true, document_type: 'invoice', status: 'sent', journal_entry_id: REGISTRATION, ...over },
      })
    /** The credit notes standing against the invoice: none unless a row is given. */
    const creditsRead = (rows: unknown[] = []) => enqueue({ data: rows })
    const ownDocument = (fields: Record<string, string | File> = {}) =>
      makeRequest({ file: pdf('sjalvfaktura.pdf'), upload_source: 'file_upload', dedupe_by_content: 'true', self_billed_invoice_id: INVOICE_ID, ...fields })

    it('stores the file onto the registration verifikat as a person-created link the rule placed, never deduped', async () => {
      invoiceRead()
      creditsRead()
      enqueue({ data: [] }) // nothing of these bytes on the verifikat yet
      uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-sf', journal_entry_id: REGISTRATION }))

      const res = await POST(ownDocument() as never, createMockRouteParams({}))
      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

      expect(status).toBe(200)
      expect(body.data).toMatchObject({ id: 'doc-sf', journal_entry_id: REGISTRATION })
      expect(body.data).not.toHaveProperty('deduplicated')
      // The invoice is read as the company's, never by its id alone, and so
      // are the credit notes standing against it (an undone one is cancelled).
      expect(findCalls('invoices', 'eq')).toEqual([
        ['id', INVOICE_ID],
        ['company_id', 'company-1'],
        ['company_id', 'company-1'],
        ['credited_invoice_id', INVOICE_ID],
      ])
      expect(findCall('invoices', 'neq')).toEqual(['status', 'cancelled'])
      expect(uploadDocumentMock).toHaveBeenCalledOnce()
      expect(uploadDocumentMock.mock.calls[0][4]).toEqual({
        upload_source: 'file_upload',
        journal_entry_id: REGISTRATION,
        journal_entry_line_id: undefined,
        // Nobody picked the verifikat among others: the person added the document, the rule placed it.
        linkBasis: { link_basis: 'user_created', link_evidence: { rule_id: 'self_billed_own_document' } },
        deferUploadedEvent: true,
      })
    })

    it('answers the copy of these bytes already on the verifikat instead of storing a second one', async () => {
      const file = pdf('sjalvfaktura.pdf')
      const sha = await computeSHA256(await file.arrayBuffer())
      invoiceRead()
      creditsRead()
      enqueue({ data: [makeDocumentAttachment({ id: 'doc-on-je', journal_entry_id: REGISTRATION, sha256_hash: sha })] })

      const res = await POST(ownDocument({ file }) as never, createMockRouteParams({}))
      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)

      expect(status).toBe(200)
      expect(body.data).toMatchObject({ id: 'doc-on-je', deduplicated: true, duplicate_of: 'doc-on-je' })
      expect(uploadDocumentMock).not.toHaveBeenCalled()
      expect(findCalls('document_attachments', 'eq')).toEqual([
        ['company_id', 'company-1'],
        ['journal_entry_id', REGISTRATION],
        ['sha256_hash', sha],
        ['is_current_version', true],
      ])
      // A struck row is not the verifikat's underlag: only an unstruck one answers.
      expect(findCall('document_attachments', 'is')).toEqual(['link_struck_at', null])
    })

    it.each<[string, Record<string, unknown>]>([
      ['kontantmetoden, where the registration posted no verifikat', { journal_entry_id: null }],
      ['a credited registration', { status: 'credited' }],
      ['an invoice that is not a självfaktura', { is_self_billed: false }],
    ])('uploads an ordinary document for %s, deduped as asked', async (_label, over) => {
      invoiceRead(over)
      uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-ref', journal_entry_id: null }))

      const res = await POST(ownDocument() as never, createMockRouteParams({}))

      expect(res.status).toBe(200)
      expect(uploadDocumentMock.mock.calls[0][4]).toEqual(
        expect.objectContaining({
          journal_entry_id: undefined,
          dedupeByContent: true,
          linkBasis: { link_basis: 'user_confirmed', link_evidence: null },
        }),
      )
      expect(findCall('document_attachments', 'select')).toBeUndefined()
      // The rule names no verifikat from the row alone: no credit note is read.
      expect(findCalls('invoices', 'eq')).toHaveLength(2)
    })

    it("uploads an ordinary document while a credit note stands against it: a partial credit leaves the status as it was", async () => {
      invoiceRead({ status: 'paid' })
      creditsRead([{ id: 'credit-1' }])
      uploadDocumentMock.mockResolvedValue(makeDocumentAttachment({ id: 'doc-ref', journal_entry_id: null }))

      const res = await POST(ownDocument() as never, createMockRouteParams({}))

      expect(res.status).toBe(200)
      expect(uploadDocumentMock.mock.calls[0][4]).toEqual(
        expect.objectContaining({ journal_entry_id: undefined, dedupeByContent: true }),
      )
      expect(findCall('document_attachments', 'select')).toBeUndefined()
    })

    it('returns 500 and stores nothing when the credit notes cannot be read', async () => {
      invoiceRead()
      enqueue({ data: null, error: { message: 'connection reset' } })

      const res = await POST(ownDocument() as never, createMockRouteParams({}))

      expect(res.status).toBe(500)
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('refuses a locked year with its reason, and stores nothing elsewhere instead', async () => {
      invoiceRead()
      creditsRead()
      enqueue({ data: [] })
      uploadDocumentMock.mockRejectedValue(new Error('Cannot attach to a locked/closed fiscal period'))

      const res = await POST(ownDocument() as never, createMockRouteParams({}))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(400)
      expect(body.error.code).toBe('DOC_UPLOAD_PERIOD_LOCKED')
      // No second try as a free document: that one would reach the Inkorg.
      expect(uploadDocumentMock).toHaveBeenCalledOnce()
    })

    it.each<[string, string, boolean]>([
      ["an invoice that is not the company's", INVOICE_ID, true],
      ['an id that is no uuid', 'not-a-uuid', false],
    ])('returns 404 for %s, and stores nothing', async (_label, invoiceId, looksUp) => {
      enqueue({ data: null })

      const res = await POST(ownDocument({ self_billed_invoice_id: invoiceId }) as never, createMockRouteParams({}))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(404)
      expect(body.error.code).toBe('INVOICE_NOT_FOUND')
      expect(findCall('invoices', 'select') !== undefined).toBe(looksUp)
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('returns 500 and stores nothing when the invoice cannot be read', async () => {
      enqueue({ data: null, error: { message: 'connection reset' } })

      const res = await POST(ownDocument() as never, createMockRouteParams({}))

      expect(res.status).toBe(500)
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })

    it('refuses a verifikat named beside it, before anything is read', async () => {
      const res = await POST(ownDocument({ journal_entry_id: JE_ID }) as never, createMockRouteParams({}))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)

      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(findCall('invoices', 'select')).toBeUndefined()
      expect(uploadDocumentMock).not.toHaveBeenCalled()
    })
  })
})
