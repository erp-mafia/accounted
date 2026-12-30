import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  DOCUMENT_UPLOAD_CREATE_URL,
  INBOX_UPLOAD_COMPLETE_URL,
  INBOX_UPLOAD_CREATE_URL,
  postDocumentForm,
  uploadViaSignedUrl,
} from '../direct-upload'

const UPLOAD_ID = '33333333-3333-4333-8333-333333333333'
const SIGNED_URL =
  'https://proj.supabase.co/storage/v1/object/upload/sign/documents/documents/c/u/pending/x.pdf?token=signed'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function reservationResponse(): Response {
  return jsonResponse({
    data: { upload_id: UPLOAD_ID, upload_url: SIGNED_URL, expires_at: '2026-08-28T12:00:00.000Z' },
  })
}

function fakeFile(): File {
  return new File([new Uint8Array(16)], 'faktura.pdf', { type: 'application/pdf' })
}

type Call = { url: string; init: RequestInit | undefined }

function fetchSequence(responses: Array<Response | (() => Response)>) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    const next = responses.shift()
    if (!next) throw new Error('unexpected fetch')
    return typeof next === 'function' ? next() : next
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

describe('uploadViaSignedUrl', () => {
  it('runs create, PUT to the raw signed URL, then complete, and resolves to the complete response', async () => {
    const completeRes = jsonResponse({ data: { inbox_item_id: 'inbox-1' } })
    const { fetchImpl, calls } = fetchSequence([
      reservationResponse(),
      new Response(null, { status: 200 }),
      completeRes,
    ])
    const file = fakeFile()

    const res = await uploadViaSignedUrl(file, { fetchImpl })

    expect(res).toBe(completeRes)
    expect(calls.map((c) => c.url)).toEqual([INBOX_UPLOAD_CREATE_URL, SIGNED_URL, INBOX_UPLOAD_COMPLETE_URL])

    // 1. create: JSON metadata only, never the bytes
    expect(calls[0].init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      file_name: 'faktura.pdf',
      mime_type: 'application/pdf',
      size_bytes: 16,
    })

    // 2. PUT: the file itself, typed, no upsert onto an existing key
    expect(calls[1].init?.method).toBe('PUT')
    expect(calls[1].init?.headers).toEqual({ 'content-type': 'application/pdf', 'x-upsert': 'false' })
    expect(calls[1].init?.body).toBe(file)

    // 3. complete: the reservation and the declared file metadata
    expect(calls[2].init?.method).toBe('POST')
    expect(JSON.parse(String(calls[2].init?.body))).toEqual({
      upload_id: UPLOAD_ID,
      file_name: 'faktura.pdf',
      mime_type: 'application/pdf',
    })
  })

  it('asks for the URL by the type the content shows, for a file with neither a type nor an extension', async () => {
    const { fetchImpl, calls } = fetchSequence([reservationResponse(), new Response(null, { status: 200 }), jsonResponse({ data: {} })])

    await uploadViaSignedUrl(new File(['%PDF-1.4 faktura'], 'Faktura nr. 12', { type: '' }), { fetchImpl })

    const named = { file_name: 'Faktura nr. 12', mime_type: 'application/pdf' }
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject(named)
    expect(calls[1].init?.headers).toMatchObject({ 'content-type': 'application/pdf' })
    expect(JSON.parse(String(calls[2].init?.body))).toMatchObject(named)
  })

  it('returns the create response unchanged when the reservation is refused, and sends nothing else', async () => {
    const limited = jsonResponse({ error: { code: 'RATE_LIMITED', message: 'För många' } }, 429)
    const { fetchImpl, calls } = fetchSequence([limited])

    const res = await uploadViaSignedUrl(fakeFile(), { fetchImpl })

    expect(res).toBe(limited)
    expect(calls).toHaveLength(1)
  })

  it('aborts before complete when Storage rejects the PUT, surfacing the status in an envelope', async () => {
    const { fetchImpl, calls } = fetchSequence([
      reservationResponse(),
      new Response('token expired', { status: 403 }),
    ])

    const res = await uploadViaSignedUrl(fakeFile(), { fetchImpl })

    expect(calls).toHaveLength(2)
    expect(res.ok).toBe(false)
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('INBOX_UPLOAD_STORAGE_REJECTED')
    expect(body.error.message).toContain('403')
    expect(body.error.message).toContain('Försök igen')
  })

  it('throws when the reservation is malformed rather than PUTting to nowhere', async () => {
    const { fetchImpl, calls } = fetchSequence([jsonResponse({ data: { upload_id: UPLOAD_ID } })])

    await expect(uploadViaSignedUrl(fakeFile(), { fetchImpl })).rejects.toThrow(/upload_url/)
    expect(calls).toHaveLength(1)
  })
})

// The archive's own upload routes (POST /api/documents, versions, the import
// attach) read their file through readUploadedFile: inline below the hosted
// body cap, staged in Storage above it.
describe('postDocumentForm', () => {
  afterEach(() => vi.unstubAllEnvs())

  const ROUTE = '/api/documents'
  const bigPdf = () => new File([new Uint8Array(5 * 1024 * 1024)], 'årsredovisning.pdf', { type: 'application/pdf' })

  it('sends a file that fits inline as `file`, in one request', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const routeRes = jsonResponse({ data: { id: 'doc-1' } })
    const { fetchImpl, calls } = fetchSequence([routeRes])
    const form = new FormData()
    form.append('upload_source', 'file_upload')
    const file = fakeFile()

    const res = await postDocumentForm(ROUTE, form, file, { fetchImpl })

    expect(res).toBe(routeRes)
    expect(calls.map((c) => c.url)).toEqual([ROUTE])
    const sent = calls[0].init?.body as FormData
    expect(sent.get('file')).toBeInstanceOf(File)
    expect(sent.get('upload_source')).toBe('file_upload')
    expect(sent.get('upload_id')).toBeNull()
  })

  it('stages a file over the hosted cap in Storage and posts the reference instead of the bytes', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const routeRes = jsonResponse({ data: { id: 'doc-1' } })
    const { fetchImpl, calls } = fetchSequence([reservationResponse(), new Response(null, { status: 200 }), routeRes])
    const form = new FormData()
    form.append('journal_entry_id', 'je-1')
    const file = bigPdf()

    const res = await postDocumentForm(ROUTE, form, file, { fetchImpl })

    expect(res).toBe(routeRes)
    expect(calls.map((c) => c.url)).toEqual([DOCUMENT_UPLOAD_CREATE_URL, SIGNED_URL, ROUTE])
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      file_name: 'årsredovisning.pdf',
      mime_type: 'application/pdf',
      size_bytes: file.size,
    })
    expect(calls[1].init?.method).toBe('PUT')
    const put = calls[1].init?.body as File
    expect(put).toBeInstanceOf(File)
    expect(put.name).toBe('årsredovisning.pdf')
    expect(put.size).toBe(file.size)
    const sent = calls[2].init?.body as FormData
    expect(sent.get('file')).toBeNull()
    expect(sent.get('upload_id')).toBe(UPLOAD_ID)
    expect(sent.get('file_name')).toBe('årsredovisning.pdf')
    expect(sent.get('mime_type')).toBe('application/pdf')
    expect(sent.get('journal_entry_id')).toBe('je-1')
  })

  it('stages a large file with neither a type nor an extension as what its content shows', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const { fetchImpl, calls } = fetchSequence([reservationResponse(), new Response(null, { status: 200 }), jsonResponse({ data: { id: 'doc-1' } })])

    await postDocumentForm(ROUTE, new FormData(), new File(['%PDF-1.4\n', new Uint8Array(5_000_000)], 'protokoll', { type: '' }), { fetchImpl })

    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({ file_name: 'protokoll', mime_type: 'application/pdf' })
    expect((calls[2].init?.body as FormData).get('mime_type')).toBe('application/pdf')
  })

  it('returns a refused reservation as it is and never calls the route', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const refused = jsonResponse({ error: { code: 'DOC_UPLOAD_TOO_LARGE', message: 'Filen är för stor.' } }, 400)
    const { fetchImpl, calls } = fetchSequence([refused])

    const res = await postDocumentForm(ROUTE, new FormData(), bigPdf(), { fetchImpl })

    expect(res).toBe(refused)
    expect(calls).toHaveLength(1)
  })

  it('surfaces a Storage rejection and never calls the route', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const { fetchImpl, calls } = fetchSequence([reservationResponse(), new Response('nope', { status: 413 })])

    const res = await postDocumentForm(ROUTE, new FormData(), bigPdf(), { fetchImpl })

    expect(res.status).toBe(413)
    expect(calls).toHaveLength(2)
  })

  it('sends the bytes it read up front, not the reference to the picked file (crm#1664)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const { fetchImpl, calls } = fetchSequence([jsonResponse({ data: { id: 'doc-1' } })])
    const picked = new File([new TextEncoder().encode('%PDF-1.7 underlag')], 'kvitto.pdf', {
      type: 'application/pdf',
      lastModified: 1_700_000_000_000,
    })

    await postDocumentForm(ROUTE, new FormData(), picked, { fetchImpl })

    const sent = (calls[0].init?.body as FormData).get('file') as File
    expect(sent).not.toBe(picked)
    expect(sent.name).toBe('kvitto.pdf')
    expect(sent.type).toBe('application/pdf')
    expect(sent.lastModified).toBe(1_700_000_000_000)
    expect(new TextDecoder().decode(await sent.arrayBuffer())).toBe('%PDF-1.7 underlag')
  })

  it('names a file the browser cannot read and sends nothing, instead of failing as a network error (crm#1664)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', '')
    const { fetchImpl, calls } = fetchSequence([])
    const picked = fakeFile()
    vi.spyOn(picked, 'arrayBuffer').mockRejectedValue(new DOMException('unreadable', 'NotReadableError'))

    const res = await postDocumentForm(ROUTE, new FormData(), picked, { fetchImpl })

    expect(calls).toHaveLength(0)
    expect(res.ok).toBe(false)
    const body = await res.json()
    expect(body.error.code).toBe('DOC_UPLOAD_FILE_UNREADABLE')
    expect(body.error.message).toMatch(/kunde inte läsa filen/)
    expect(body.error.message_en).toMatch(/could not read the file/)
  })

  it('sends a large file inline on self-hosted, where no proxy caps the body', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const { fetchImpl, calls } = fetchSequence([jsonResponse({ data: { id: 'doc-1' } })])

    await postDocumentForm(ROUTE, new FormData(), bigPdf(), { fetchImpl })

    expect(calls.map((c) => c.url)).toEqual([ROUTE])
    expect((calls[0].init?.body as FormData).get('file')).toBeInstanceOf(File)
  })
})
