import { describe, it, expect, vi, beforeEach } from 'vitest'
import { StorageApiError } from '@supabase/supabase-js'
import { eventBus } from '@/lib/events/bus'
import { makeDocumentAttachment } from '@/tests/helpers'
import sharp from 'sharp'
import { receiptImage, receiptImageFormats } from '@/tests/fixtures/receipt-images'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'
import { isOutage } from '@/lib/errors/outage'
import { classifyError, isPeriodLockRefusal } from '@/lib/errors/get-structured-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'

// ============================================================
// Mock: separate client (no .then) from query builder (thenable)
// ============================================================

let resultIdx: number
let results: Array<{ data?: unknown; error?: unknown }>

function makeBuilder() {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'insert', 'update', 'delete', 'lte', 'gte', 'in', 'not', 'or', 'order', 'limit', 'is']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.single = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.maybeSingle = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.then = (resolve: (v: unknown) => void) => resolve(results[resultIdx++] ?? { data: null, error: null })
  return b
}

function makeClient(storageOverrides: Record<string, unknown> = {}) {
  return {
    from: vi.fn().mockImplementation(() => makeBuilder()),
    rpc: vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null }),
    storage: {
      getBucket: vi.fn().mockResolvedValue({ data: { id: 'documents' }, error: null }),
      createBucket: vi.fn().mockResolvedValue({ data: { name: 'documents' }, error: null }),
      from: vi.fn().mockReturnValue({
        upload: vi.fn().mockResolvedValue({ data: {}, error: null }),
        createSignedUploadUrl: vi.fn().mockResolvedValue({
          data: { signedUrl: 'https://example.com/signed-upload' },
          error: null,
        }),
        download: vi.fn().mockResolvedValue({
          data: new Blob(['test content']),
          error: null,
        }),
        list: vi.fn().mockResolvedValue({ data: [], error: null }),
        move: vi.fn().mockResolvedValue({ data: {}, error: null }),
        remove: vi.fn().mockResolvedValue({ data: [], error: null }),
        getPublicUrl: vi.fn().mockReturnValue({
          data: { publicUrl: 'https://example.com/file.pdf' },
        }),
        ...storageOverrides,
      }),
    },
  }
}

// Storage calls run on the service-role client (the storage SELECT policy is
// per-uploader-folder); tests set this override to control the downloaded
// bytes.
let serviceClientOverride: ReturnType<typeof makeClient> | null = null

vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn(() => serviceClientOverride ?? makeClient()),
}))

// after() throws outside a request scope, which is where every test runs.
// That is the default here too; the deferral tests swap in a capturing
// implementation to stand in for a live request.
const afterMock = vi.hoisted(() => vi.fn())
vi.mock('next/server', () => ({ after: afterMock }))

function afterOutsideRequestScope(): never {
  throw new Error('after() called outside a request scope')
}

import {
  uploadDocument,
  createNewVersion,
  deleteDocument,
  detectFileMagic,
  validateDocumentMagicBytes,
  buildDocumentStoragePath,
  buildPendingDocumentStoragePath,
  buildReservedDocumentStoragePath,
  cleanupExpiredPendingDocumentUploads,
  createPendingDocumentUpload,
  completePendingDocumentUpload,
  findPendingDocumentUploadName,
  computeSHA256,
  resolveStoredMimeType,
  PENDING_DOCUMENT_UPLOAD_RETENTION_MS,
  SIGNED_DOCUMENT_UPLOAD_TTL_MS,
  documentStoragePathCandidates,
  downloadDocumentObject,
  _resetBucketVerified,
  validateDocumentFile,
  declaredDocumentType,
  MAX_DOCUMENT_SIZE,
  isArchivedForOwnJournalEntry,
} from '../document-service'

// The id a new upload's storage key starts with (crypto.randomUUID()).
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'

// A minimal valid PDF byte sequence (header + EOF): passes magic-byte check.
function pdfBuffer(payload = 'test'): ArrayBuffer {
  return new TextEncoder().encode(`%PDF-1.4\n${payload}\n%%EOF\n`).buffer as ArrayBuffer
}

beforeEach(() => {
  vi.clearAllMocks()
  afterMock.mockImplementation(afterOutsideRequestScope)
  eventBus.clear()
  _resetBucketVerified()
  resultIdx = 0
  results = []
  serviceClientOverride = null
})

describe('receipt image upload metadata', () => {
  const pairs = receiptImageFormats.flatMap((actual) =>
    receiptImageFormats.map((declared) => ({ actual, declared })),
  )
  // A signed upload's id, as createPendingDocumentUpload issues it.
  const UPLOAD = '77777777-7777-4777-8777-777777777777'

  it.each([...receiptImageFormats, 'embedded-pdf'] as const)('uses a decodable %s fixture', async (format) => {
    const decoded = await sharp(Buffer.from(receiptImage(format))).raw().toBuffer({ resolveWithObject: true })
    expect(decoded.info).toMatchObject({ width: 8, height: 8, channels: 3 })
  })

  it('identifies an image before a PDF marker embedded inside it', () => {
    const buffer = receiptImage('embedded-pdf')
    expect(detectFileMagic(new Uint8Array(buffer))).toBe('image/jpeg')
    expect(validateDocumentMagicBytes(buffer, 'image/jpeg')).toBeNull()
    expect(validateDocumentMagicBytes(buffer, 'application/pdf')).toMatch(/matchar inte/)
  })

  it.each(pairs)('archives $actual declared $declared with unchanged bytes and detected metadata', async ({ actual, declared }) => {
    const buffer = receiptImage(actual)
    const fileName = `receipt.${declared}`
    const hash = await computeSHA256(buffer)
    results = [{ data: makeDocumentAttachment(), error: null }]
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const client = makeClient({ upload })

    await uploadDocument(client as never, 'user-1', 'company-1', {
      name: fileName, buffer, type: `image/${declared}`,
    })

    expect(upload).toHaveBeenCalledWith(expect.any(String), buffer, {
      contentType: `image/${actual}`, upsert: false,
    })
    expect(client.from.mock.results[0].value.insert).toHaveBeenCalledWith(expect.objectContaining({
      file_name: fileName, mime_type: `image/${actual}`, sha256_hash: hash,
      file_size_bytes: buffer.byteLength,
    }))
    // Upload compatibility must not silently weaken archive-integrity or
    // support-attachment callers of the strict validator.
    const strictResult = validateDocumentMagicBytes(buffer, `image/${declared}`)
    if (actual === declared) expect(strictResult).toBeNull()
    else expect(strictResult).toMatch(/matchar inte/)
  })

  it.each(pairs)('versions $actual declared $declared using the detected type', async ({ actual, declared }) => {
    const buffer = receiptImage(actual)
    results = [
      { data: { company_id: 'company-1' }, error: null },
      { data: 'doc-2', error: null },
      { data: makeDocumentAttachment({ id: 'doc-2', version: 2 }), error: null },
    ]
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const client = makeClient({ upload })
    await createNewVersion(client as never, 'user-1', 'doc-1', {
      name: `receipt.${declared}`, buffer, type: `image/${declared}`,
    })
    expect(upload).toHaveBeenCalledWith(expect.any(String), buffer, {
      contentType: `image/${actual}`, upsert: false,
    })
    expect(client.rpc).toHaveBeenCalledWith('create_document_version', expect.objectContaining({
      p_mime_type: `image/${actual}`, p_sha256_hash: await computeSHA256(buffer),
      p_file_name: `receipt.${declared}`,
    }))
  })

  // A receipt whose mail names the wrong type was refused, and its sender asked to send the same file again.
  it.each([
    { buffer: receiptImage('jpeg'), type: 'application/pdf', shown: 'image/jpeg' },
    { buffer: receiptImage('heic'), type: 'image/jpeg', shown: 'image/heic' },
    { buffer: pdfBuffer(), type: 'image/pdf', shown: 'application/pdf' },
    { buffer: pdfBuffer(), type: 'image/png', shown: 'application/pdf' },
    { buffer: receiptImage('webp'), type: 'application/octet-stream', shown: 'image/webp' },
  ])('archives a $shown declared $type as what it is, and a new version of it', async ({ buffer, type, shown }) => {
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    results = [{ data: makeDocumentAttachment(), error: null }]
    const client = makeClient({ upload })
    await uploadDocument(client as never, 'user-1', 'company-1', { name: 'receipt', buffer, type })
    expect(upload).toHaveBeenLastCalledWith(expect.any(String), buffer, { contentType: shown, upsert: false })
    expect(client.from.mock.results[0].value.insert).toHaveBeenCalledWith(expect.objectContaining({
      mime_type: shown, sha256_hash: await computeSHA256(buffer),
    }))

    resultIdx = 0
    results = [
      { data: { company_id: 'company-1' }, error: null },
      { data: 'doc-2', error: null },
      { data: makeDocumentAttachment({ id: 'doc-2', version: 2 }), error: null },
    ]
    await createNewVersion(client as never, 'user-1', 'doc-1', { name: 'receipt', buffer, type })
    expect(upload).toHaveBeenLastCalledWith(expect.any(String), buffer, { contentType: shown, upsert: false })
    expect(client.rpc).toHaveBeenCalledWith('create_document_version', expect.objectContaining({ p_mime_type: shown }))
    // The strict check an integrity check asks stays strict.
    expect(validateDocumentMagicBytes(buffer, type)).not.toBeNull()
  })

  it.each([
    { buffer: new TextEncoder().encode('not an image').buffer, type: 'image/png' },
    { buffer: new TextEncoder().encode('<!DOCTYPE html><html></html>').buffer, type: 'application/pdf' },
    { buffer: new TextEncoder().encode('<!DOCTYPE html><html>%PDF-1.4</html>').buffer, type: 'image/pdf' },
    { buffer: new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer, type: 'application/pdf' },
    { buffer: new Uint8Array([0xff, 0xd8]).buffer, type: 'image/jpeg' },
    { buffer: new TextEncoder().encode('GIF89a').buffer, type: 'image/webp' },
  ])('rejects unrecognized content declared $type', async ({ buffer, type }) => {
    const upload = vi.fn()
    const attempt = uploadDocument(makeClient({ upload }) as never, 'user-1', 'company-1', {
      name: 'receipt', buffer, type,
    })
    await expect(attempt).rejects.toThrow(/matchar inte|kunde inte verifieras/)
    // Coded, as the staged-upload path is: an MCP upload of the wrong bytes read UNKNOWN_ERROR.
    await expect(attempt).rejects.toMatchObject({ code: 'DOC_UPLOAD_INVALID_CONTENT' })
    expect(upload).not.toHaveBeenCalled()
  })

  it('preserves public upload size and declaration checks', () => {
    expect(validateDocumentFile({ size: 0, type: 'image/jpeg' })).not.toBeNull()
    expect(validateDocumentFile({ size: MAX_DOCUMENT_SIZE + 1, type: 'image/png' })).not.toBeNull()
    for (const type of [undefined, '', 'application/octet-stream', 'image/gif', 'image/svg+xml']) {
      expect(validateDocumentFile({ size: 100, type })).not.toBeNull()
    }
    // The iPhone default is a document like any other picture.
    expect(validateDocumentFile({ size: 100, type: 'image/heic' })).toBeNull()
    expect(validateDocumentFile({ size: 100, type: 'image/heif' })).toBeNull()
  })

  it('takes the type from the extension when the browser declared none, and never overrides a declared one', () => {
    expect(declaredDocumentType({ name: 'IMG_7484.heic', type: '' })).toBe('image/heic')
    expect(declaredDocumentType({ name: 'IMG_7484.HEIF', type: null })).toBe('image/heif')
    expect(declaredDocumentType({ name: 'kvitto.pdf', type: undefined })).toBe('application/pdf')
    expect(declaredDocumentType({ name: 'kvitto.pdf', type: 'image/jpeg' })).toBe('image/jpeg')
    expect(declaredDocumentType({ name: 'okänd.xyz', type: '' })).toBe('')
    // The generic type a browser sends for a file it does not know is no declaration either.
    expect(declaredDocumentType({ name: 'IMG_7484.heic', type: 'application/octet-stream' })).toBe('image/heic')
    expect(declaredDocumentType({ name: 'okänd.xyz', type: 'application/octet-stream' })).toBe('application/octet-stream')
    expect(declaredDocumentType({ name: null, type: '' })).toBe('')
  })

  it.each(pairs)('completes and retries $actual declared $declared with canonical Storage metadata', async ({ actual, declared }) => {
    const buffer = receiptImage(actual)
    const fileName = `receipt.${declared}`
    const permanentPath = buildReservedDocumentStoragePath('company-1', 'user-1', UPLOAD, fileName)
    const pendingPath = buildPendingDocumentStoragePath('company-1', 'user-1', UPLOAD, fileName)
    const document = makeDocumentAttachment({
      id: UPLOAD, file_name: fileName, mime_type: `image/${actual}`,
      storage_path: permanentPath, sha256_hash: await computeSHA256(buffer),
    })
    results = [{ data: null, error: null }, { data: document, error: null }]
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    const download = vi.fn().mockResolvedValue({
      data: new Blob([buffer], { type: `image/${declared}` }), error: null,
    })
    serviceClientOverride = makeClient({ upload, download, remove })
    const client = makeClient()
    const complete = () => completePendingDocumentUpload(
      client as never, 'company-1', 'user-1', UPLOAD, fileName, `image/${declared}`,
    )

    const completed = await complete()
    expect(completed).toEqual({ document, buffer })
    expect(upload).toHaveBeenCalledWith(permanentPath, buffer, {
      contentType: `image/${actual}`, upsert: false,
    })
    expect(client.from.mock.results[1].value.insert).toHaveBeenCalledWith(expect.objectContaining({
      id: UPLOAD, file_name: fileName, mime_type: `image/${actual}`,
      sha256_hash: document.sha256_hash,
    }))
    expect(remove).toHaveBeenCalledWith([pendingPath])

    results.push({ data: document, error: null })
    expect((await complete()).document).toEqual(document)
    expect(upload).toHaveBeenCalledOnce()
  })

  it('keeps a finalized object on an insert failure and resumes without pending bytes', async () => {
    const buffer = receiptImage('jpeg')
    const permanentPath = buildReservedDocumentStoragePath('company-1', 'user-1', UPLOAD, 'receipt.png')
    const document = makeDocumentAttachment({
      id: UPLOAD, file_name: 'receipt.png', mime_type: 'image/jpeg',
      storage_path: permanentPath, sha256_hash: await computeSHA256(buffer),
    })
    results = [
      { data: null, error: null },
      { data: null, error: { code: '08006', message: 'connection lost' } },
      { data: null, error: null },
    ]
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    const download = vi.fn().mockResolvedValue({ data: new Blob([buffer], { type: 'image/png' }), error: null })
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    serviceClientOverride = makeClient({ download, upload, remove })
    const complete = () => completePendingDocumentUpload(
      makeClient() as never, 'company-1', 'user-1', UPLOAD, 'receipt.png', 'image/png',
    )
    await expect(complete()).rejects.toThrow('connection lost')
    expect(remove).not.toHaveBeenCalledWith([permanentPath])

    results.push({ data: null, error: null }, { data: document, error: null })
    download.mockResolvedValueOnce({ data: null, error: { message: 'pending expired' } })
      .mockResolvedValueOnce({ data: new Blob([buffer], { type: 'image/jpeg' }), error: null })
    expect((await complete()).document).toEqual(document)
    expect(upload).toHaveBeenCalledOnce()
  })

  it.each(['different bytes', 'wrong MIME'])('rejects a permanent object collision with %s without deleting it', async (reason) => {
    const buffer = receiptImage('jpeg')
    results = [{ data: null, error: null }]
    const remove = vi.fn()
    serviceClientOverride = makeClient({
      upload: vi.fn().mockResolvedValue({ data: null, error: { message: 'already exists' } }),
      download: vi.fn()
        .mockResolvedValueOnce({ data: new Blob([buffer], { type: 'image/png' }), error: null })
        .mockResolvedValueOnce({
          data: new Blob([reason === 'different bytes' ? receiptImage('png') : buffer], {
            type: reason === 'wrong MIME' ? 'image/png' : 'image/jpeg',
          }), error: null,
        }),
      remove,
    })
    const client = makeClient()
    await expect(completePendingDocumentUpload(
      client as never, 'company-1', 'user-1', UPLOAD, 'receipt.png', 'image/png',
    )).rejects.toThrow(/different file content|different content type/)
    expect(remove).not.toHaveBeenCalled()
    expect(client.from).toHaveBeenCalledOnce()
  })

  it('concurrent signed completions converge without replacing or deleting archived bytes', async () => {
    const buffer = receiptImage('jpeg')
    const objects = new Map<string, Blob>()
    const pendingPath = buildPendingDocumentStoragePath('company-1', 'user-1', UPLOAD, 'receipt.png')
    const permanentPath = buildReservedDocumentStoragePath('company-1', 'user-1', UPLOAD, 'receipt.png')
    objects.set(pendingPath, new Blob([buffer], { type: 'image/png' }))
    const upload = vi.fn(async (path: string, bytes: ArrayBuffer, options: { contentType: string }) => {
      if (objects.has(path)) return { data: null, error: { message: 'already exists' } }
      objects.set(path, new Blob([bytes], { type: options.contentType }))
      return { data: {}, error: null }
    })
    const remove = vi.fn(async (paths: string[]) => {
      paths.forEach((path) => objects.delete(path))
      return { data: [], error: null }
    })
    serviceClientOverride = makeClient({
      upload, remove,
      download: vi.fn(async (path: string) => ({ data: objects.get(path) ?? null, error: null })),
    })
    let document: ReturnType<typeof makeDocumentAttachment> | null = null
    let insertArrivals = 0
    let release = () => {}
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const client = makeClient()
    client.from.mockImplementation(() => {
      const builder = makeBuilder()
      let payload: Record<string, unknown>
      builder.insert = vi.fn((value: Record<string, unknown>) => { payload = value; return builder })
      builder.maybeSingle = vi.fn(async () => ({ data: document, error: null }))
      builder.single = vi.fn(async () => {
        if (++insertArrivals === 2) release()
        await barrier
        if (document) return { data: null, error: { code: '23505', message: 'already exists' } }
        document = makeDocumentAttachment(payload)
        return { data: document, error: null }
      })
      return builder
    })
    const handler = vi.fn()
    eventBus.on('document.uploaded', handler)
    const completed = await Promise.all(['image/png', 'image/webp'].map((type) =>
      completePendingDocumentUpload(client as never, 'company-1', 'user-1', UPLOAD, 'receipt.png', type),
    ))
    expect(completed[0].document).toEqual(completed[1].document)
    expect(completed[0].document.mime_type).toBe('image/jpeg')
    expect(completed[0].document.sha256_hash).toBe(await computeSHA256(buffer))
    expect(objects.size).toBe(1)
    expect(await objects.get(permanentPath)!.arrayBuffer()).toEqual(buffer)
    expect(objects.get(permanentPath)!.type).toBe('image/jpeg')
    expect(upload).toHaveBeenCalledTimes(2)
    expect(remove).not.toHaveBeenCalledWith([permanentPath])
    expect(handler).toHaveBeenCalledOnce()
  })

  it('accepts a lost final upload response only after verifying the object', async () => {
    const buffer = receiptImage('jpeg')
    const document = makeDocumentAttachment({ id: UPLOAD, mime_type: 'image/jpeg' })
    results = [{ data: null, error: null }, { data: document, error: null }]
    serviceClientOverride = makeClient({
      upload: vi.fn().mockResolvedValue({ data: null, error: { message: 'response lost' } }),
      download: vi.fn()
        .mockResolvedValueOnce({ data: new Blob([buffer], { type: 'image/png' }), error: null })
        .mockResolvedValueOnce({ data: new Blob([buffer], { type: 'image/jpeg' }), error: null }),
    })
    const completed = await completePendingDocumentUpload(
      makeClient() as never, 'company-1', 'user-1', UPLOAD, 'receipt.png', 'image/png',
    )
    expect(completed).toEqual({ document, buffer })
  })

  it('does not delete a permanent object when a completion that shows no document loses a race', async () => {
    results = [{ data: null, error: null }]
    const remove = vi.fn()
    serviceClientOverride = makeClient({
      download: vi.fn()
        .mockResolvedValueOnce({ data: null, error: { message: 'already finalized' } })
        .mockResolvedValueOnce({ data: new Blob(['<html></html>'], { type: 'text/html' }), error: null }),
      remove,
    })
    await expect(completePendingDocumentUpload(
      makeClient() as never, 'company-1', 'user-1', UPLOAD, 'receipt.png', 'application/pdf',
    )).rejects.toMatchObject({ code: 'DOC_UPLOAD_INVALID_CONTENT' })
    expect(remove).not.toHaveBeenCalled()
  })

  it('completes a signed upload of a photo called a PDF, retried or run twice, as the photo', async () => {
    const buffer = receiptImage('jpeg')
    const document = makeDocumentAttachment({
      id: UPLOAD, file_name: 'kvitto.pdf', mime_type: 'image/jpeg',
      storage_path: buildReservedDocumentStoragePath('company-1', 'user-1', UPLOAD, 'kvitto.pdf'),
      sha256_hash: await computeSHA256(buffer),
    })
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    serviceClientOverride = makeClient({ upload, download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }) })
    const checkBytes = vi.fn()
    const complete = () => completePendingDocumentUpload(
      makeClient() as never, 'company-1', 'user-1', UPLOAD, 'kvitto.pdf', 'application/pdf', undefined, { checkBytes },
    )

    results = [{ data: null, error: null }, { data: document, error: null }]
    expect((await complete()).document).toEqual(document)
    expect(upload).toHaveBeenCalledWith(document.storage_path, buffer, { contentType: 'image/jpeg', upsert: false })
    // The door's own look at the bytes gets the type they are archived as: no PDF reader is asked to open a photo.
    expect(checkBytes).toHaveBeenCalledWith(buffer, 'image/jpeg')

    // The row is there on the retry, and when another completion made it first.
    results.push({ data: document, error: null })
    expect((await complete()).document).toEqual(document)
    results.push({ data: null, error: null }, { data: null, error: { code: '23505', message: 'already exists' } }, { data: document, error: null })
    expect((await complete()).document).toEqual(document)
  })
})

describe('validateDocumentMagicBytes: application/xhtml+xml', () => {
  const toBuffer = (text: string, bom = false): ArrayBuffer => {
    const bytes = new TextEncoder().encode(bom ? `﻿${text}` : text)
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }

  it('accepts content starting with an XML declaration', () => {
    const xhtml = '<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml"></html>'
    expect(validateDocumentMagicBytes(toBuffer(xhtml), 'application/xhtml+xml')).toBeNull()
  })

  it('accepts content starting with an HTML doctype or <html>, case-insensitively', () => {
    expect(
      validateDocumentMagicBytes(toBuffer('<!DOCTYPE html>\n<html></html>'), 'application/xhtml+xml'),
    ).toBeNull()
    expect(
      validateDocumentMagicBytes(toBuffer('<!doctype HTML><html></html>'), 'application/xhtml+xml'),
    ).toBeNull()
    expect(
      validateDocumentMagicBytes(toBuffer('<HTML xmlns="http://www.w3.org/1999/xhtml"></HTML>'), 'application/xhtml+xml'),
    ).toBeNull()
  })

  it('accepts a UTF-8 BOM and leading whitespace before the marker', () => {
    expect(
      validateDocumentMagicBytes(toBuffer('\n  <?xml version="1.0"?><html></html>', true), 'application/xhtml+xml'),
    ).toBeNull()
  })

  it('rejects content that is not XHTML/XML', () => {
    expect(validateDocumentMagicBytes(toBuffer('just some text'), 'application/xhtml+xml')).toMatch(
      /kunde inte verifieras/,
    )
    expect(validateDocumentMagicBytes(pdfBuffer(), 'application/xhtml+xml')).toMatch(
      /kunde inte verifieras/,
    )
  })

  it('does not loosen validation for other declared types', () => {
    // XHTML bytes declared as PDF must still be rejected.
    expect(validateDocumentMagicBytes(toBuffer('<?xml version="1.0"?>'), 'application/pdf')).toMatch(
      /kunde inte verifieras/,
    )
    // And a real PDF still passes as PDF.
    expect(validateDocumentMagicBytes(pdfBuffer(), 'application/pdf')).toBeNull()
  })
})

describe('validateDocumentMagicBytes: text/html', () => {
  const toBuffer = (text: string): ArrayBuffer => {
    const bytes = new TextEncoder().encode(text)
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }

  it('accepts a full HTML document (mail-body underlag from the invoice inbox)', () => {
    expect(
      validateDocumentMagicBytes(toBuffer('<!doctype html>\n<html><body>Faktura 123</body></html>'), 'text/html'),
    ).toBeNull()
    expect(
      validateDocumentMagicBytes(toBuffer('<html><body>x</body></html>'), 'text/html'),
    ).toBeNull()
  })

  it('rejects fragment-shaped or plain-text content', () => {
    // The inbound pipeline wraps fragments before upload: an unwrapped
    // fragment reaching the document service is a caller bug.
    expect(validateDocumentMagicBytes(toBuffer('<div>Faktura 123</div>'), 'text/html')).toMatch(
      /kunde inte verifieras/,
    )
    expect(validateDocumentMagicBytes(toBuffer('just some text'), 'text/html')).toMatch(
      /kunde inte verifieras/,
    )
  })
})

describe('validateDocumentMagicBytes: application/json', () => {
  const toBuffer = (text: string, bom = false): ArrayBuffer => {
    const bytes = new TextEncoder().encode(bom ? `﻿${text}` : text)
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }

  it('accepts a JSON object (raw PSD2 response archive shape)', () => {
    const psd2Page = JSON.stringify({ transactions: [{ amount: '100.00' }], continuation_key: null })
    expect(validateDocumentMagicBytes(toBuffer(psd2Page), 'application/json')).toBeNull()
  })

  it('accepts a JSON array, leading whitespace, and a UTF-8 BOM', () => {
    expect(validateDocumentMagicBytes(toBuffer('[1, 2, 3]'), 'application/json')).toBeNull()
    expect(validateDocumentMagicBytes(toBuffer('\n  {"a": 1}'), 'application/json')).toBeNull()
    expect(validateDocumentMagicBytes(toBuffer('{"a": 1}', true), 'application/json')).toBeNull()
  })

  it('rejects prose placeholders and bare JSON scalars', () => {
    expect(validateDocumentMagicBytes(toBuffer('summary of the response'), 'application/json')).toMatch(
      /kunde inte verifieras/,
    )
    // Scalars parse as JSON but are not a plausible archived API response:
    // the object/array root requirement keeps the anti-placeholder defense.
    expect(validateDocumentMagicBytes(toBuffer('"just a string"'), 'application/json')).toMatch(
      /kunde inte verifieras/,
    )
    expect(validateDocumentMagicBytes(toBuffer('42'), 'application/json')).toMatch(
      /kunde inte verifieras/,
    )
    expect(validateDocumentMagicBytes(toBuffer('null'), 'application/json')).toMatch(
      /kunde inte verifieras/,
    )
  })

  it('rejects truncated JSON', () => {
    expect(validateDocumentMagicBytes(toBuffer('{"transactions": [{"amount":'), 'application/json')).toMatch(
      /kunde inte verifieras/,
    )
  })

  it('does not loosen validation for other declared types', () => {
    expect(validateDocumentMagicBytes(toBuffer('{"a": 1}'), 'application/pdf')).toMatch(
      /kunde inte verifieras/,
    )
  })
})

describe('validateDocumentMagicBytes: PDF header offset tolerance', () => {
  const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer

  const withPreamble = (preamble: string): ArrayBuffer => {
    const pdf = new Uint8Array(pdfBuffer())
    const lead = new TextEncoder().encode(preamble)
    const combined = new Uint8Array(lead.length + pdf.length)
    combined.set(lead, 0)
    combined.set(pdf, lead.length)
    return toArrayBuffer(combined)
  }

  it('accepts a PDF with a leading newline before %PDF- (ISO 32000 preamble)', () => {
    expect(validateDocumentMagicBytes(withPreamble('\n'), 'application/pdf')).toBeNull()
  })

  it('accepts a PDF with leading whitespace/junk before %PDF-', () => {
    expect(validateDocumentMagicBytes(withPreamble('   '), 'application/pdf')).toBeNull()
    expect(validateDocumentMagicBytes(withPreamble('\r\n\r\n<junk>'), 'application/pdf')).toBeNull()
  })

  it('accepts a PDF with a UTF-8 BOM before %PDF-', () => {
    const pdf = new Uint8Array(pdfBuffer())
    const combined = new Uint8Array(3 + pdf.length)
    combined.set([0xEF, 0xBB, 0xBF], 0)
    combined.set(pdf, 3)
    expect(validateDocumentMagicBytes(toArrayBuffer(combined), 'application/pdf')).toBeNull()
  })

  it('rejects when %PDF- appears only beyond the first 1024 bytes', () => {
    expect(validateDocumentMagicBytes(withPreamble('x'.repeat(1025)), 'application/pdf')).toMatch(
      /kunde inte verifieras/,
    )
  })

  it('still rejects HTML and plain text declared as PDF', () => {
    const toBuffer = (text: string): ArrayBuffer =>
      toArrayBuffer(new TextEncoder().encode(text))
    expect(
      validateDocumentMagicBytes(toBuffer('<html><body>Your invoice</body></html>'), 'application/pdf'),
    ).toMatch(/kunde inte verifieras/)
    expect(
      validateDocumentMagicBytes(toBuffer('JVBERi0xLjQKJcOkw7zDtsO'), 'application/pdf'),
    ).toMatch(/kunde inte verifieras/)
  })

  it('images stay strict at offset 0: a leading byte still rejects', () => {
    const png = new Uint8Array([0x0A, 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    expect(validateDocumentMagicBytes(toArrayBuffer(png), 'image/png')).toMatch(
      /kunde inte verifieras/,
    )
  })
})

describe('validateDocumentMagicBytes: HEIC/HEIF (ISO-BMFF ftyp brands)', () => {
  // Minimal ISO-BMFF head: a 16-byte ftyp box whose major brand is `brand`.
  // Real files carry compatible brands and media data after this, but the
  // detector only reads the first 12 bytes.
  const isoBmff = (brand: string): ArrayBuffer => {
    const bytes = new Uint8Array(16)
    bytes[3] = 16 // box size (big-endian 0x00000010)
    bytes.set([0x66, 0x74, 0x79, 0x70], 4) // 'ftyp'
    bytes.set(new TextEncoder().encode(brand), 8)
    return bytes.buffer as ArrayBuffer
  }
  const jpegBytes = (): ArrayBuffer =>
    new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]).buffer as ArrayBuffer

  it('detects HEVC-coded brands as image/heic and MIAF brands as image/heif', () => {
    for (const brand of ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']) {
      expect(detectFileMagic(new Uint8Array(isoBmff(brand)))).toBe('image/heic')
    }
    for (const brand of ['mif1', 'msf1']) {
      expect(detectFileMagic(new Uint8Array(isoBmff(brand)))).toBe('image/heif')
    }
    // Other ISO-BMFF brands (video containers) stay undetected.
    expect(detectFileMagic(new Uint8Array(isoBmff('isom')))).toBeNull()
    expect(detectFileMagic(new Uint8Array(isoBmff('qt  ')))).toBeNull()
  })

  it('accepts a heic-brand file under both declared family members', () => {
    expect(validateDocumentMagicBytes(isoBmff('heic'), 'image/heic')).toBeNull()
    expect(validateDocumentMagicBytes(isoBmff('heic'), 'image/heif')).toBeNull()
  })

  it('accepts a mif1-brand file under both declared family members', () => {
    expect(validateDocumentMagicBytes(isoBmff('mif1'), 'image/heif')).toBeNull()
    expect(validateDocumentMagicBytes(isoBmff('mif1'), 'image/heic')).toBeNull()
  })

  it('rejects garbage bytes declared image/heic (formerly blanket-exempted)', () => {
    const garbage = new TextEncoder().encode('this is not an image at all')
    const buffer = garbage.buffer.slice(garbage.byteOffset, garbage.byteOffset + garbage.byteLength) as ArrayBuffer
    expect(validateDocumentMagicBytes(buffer, 'image/heic')).toMatch(/kunde inte verifieras/)
    expect(validateDocumentMagicBytes(buffer, 'image/heif')).toMatch(/kunde inte verifieras/)
  })

  it('rejects JPEG bytes declared image/heic as a type mismatch', () => {
    expect(validateDocumentMagicBytes(jpegBytes(), 'image/heic')).toMatch(/matchar inte/)
  })

  it('does not loosen validation for other declared types', () => {
    // HEIC bytes declared as JPEG must still be rejected as a mismatch.
    expect(validateDocumentMagicBytes(isoBmff('heic'), 'image/jpeg')).toMatch(/matchar inte/)
  })
})

describe('uploadDocument', () => {
  it('computes SHA-256 hash, stores metadata, emits document.uploaded', async () => {
    const doc = makeDocumentAttachment({
      id: 'doc-1',
      file_name: 'test.pdf',
      sha256_hash: 'computed-hash',
    })

    results = [
      { data: doc, error: null }, // insert record
    ]

    const handler = vi.fn()
    eventBus.on('document.uploaded', handler)

    const supabase = makeClient()
    const result = await uploadDocument(supabase as never, 'user-1', 'company-1', {
      name: 'test.pdf',
      buffer: pdfBuffer('test content'),
      type: 'application/pdf',
    })

    expect(result.id).toBe('doc-1')
    expect(result.file_name).toBe('test.pdf')
    expect(handler).toHaveBeenCalledOnce()
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        document: expect.objectContaining({ id: 'doc-1' }),
        userId: 'user-1',
        companyId: 'company-1',
      })
    )
  })

  it('returns the existing document instead of storing a copy when dedupeByContent hits', async () => {
    const existing = makeDocumentAttachment({ id: 'doc-orig', sha256_hash: 'same' })
    results = [
      { data: [existing], error: null }, // dedupe lookup
    ]

    const handler = vi.fn()
    eventBus.on('document.uploaded', handler)

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })
    const result = await uploadDocument(supabase as never, 'user-1', 'company-1', {
      name: 'kvitto.pdf',
      buffer: pdfBuffer(),
      type: 'application/pdf',
    }, { dedupeByContent: true })

    expect(result.id).toBe('doc-orig')
    expect(result.deduplicated).toBe(true)
    // Nothing reaches storage and no document.uploaded fires: the archive
    // already holds this content, so re-extraction must not run either.
    expect(upload).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects when the dedupe lookup itself fails, touching nothing', async () => {
    // Fail closed: treating a broken lookup as "no match" would archive the
    // duplicate the flag exists to prevent, silently, on transient DB errors.
    results = [{ data: null, error: { message: 'connection reset' } }]

    const handler = vi.fn()
    eventBus.on('document.uploaded', handler)

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })

    await expect(
      uploadDocument(supabase as never, 'user-1', 'company-1', {
        name: 'kvitto.pdf',
        buffer: pdfBuffer(),
        type: 'application/pdf',
      }, { dedupeByContent: true }),
    ).rejects.toThrow(/dedupe lookup failed/i)
    expect(upload).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it('stores normally when dedupeByContent finds no match', async () => {
    results = [
      { data: [], error: null }, // dedupe lookup: miss
      { data: makeDocumentAttachment({ id: 'doc-new' }), error: null }, // insert
    ]

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })
    const result = await uploadDocument(supabase as never, 'user-1', 'company-1', {
      name: 'kvitto.pdf',
      buffer: pdfBuffer(),
      type: 'application/pdf',
    }, { dedupeByContent: true })

    expect(result.id).toBe('doc-new')
    expect(result.deduplicated).toBeUndefined()
    expect(upload).toHaveBeenCalledOnce()
  })

  it('stores a type the caller already knows, and no type key when none is given', async () => {
    results = [
      { data: makeDocumentAttachment({ id: 'doc-typed' }), error: null },
      { data: makeDocumentAttachment({ id: 'doc-plain' }), error: null },
    ]
    const supabase = makeClient()

    await uploadDocument(supabase as never, 'user-1', 'company-1', { name: 'kontoutdrag.pdf', buffer: pdfBuffer(), type: 'application/pdf' }, { doc_type: 'bank_statement' })
    await uploadDocument(supabase as never, 'user-1', 'company-1', { name: 'kvitto.pdf', buffer: pdfBuffer(), type: 'application/pdf' })

    const typed = supabase.from.mock.results[0]!.value.insert.mock.calls[0]![0] as Record<string, unknown>
    const plain = supabase.from.mock.results[1]!.value.insert.mock.calls[0]![0] as Record<string, unknown>
    expect(typed.doc_type).toBe('bank_statement')
    expect(plain.doc_type).toBeUndefined()
  })

  it('keeps a file name without a character the database refuses', async () => {
    results = [{ data: makeDocumentAttachment({ id: 'doc-1' }), error: null }]
    const supabase = makeClient()

    await uploadDocument(supabase as never, 'user-1', 'company-1', { name: 'kvitto\u0000.pdf', buffer: pdfBuffer(), type: 'application/pdf' })

    expect(supabase.from.mock.results[0]!.value.insert.mock.calls[0]![0]).toMatchObject({ file_name: 'kvitto.pdf' })
  })

  it('writes to the company-scoped key, not the legacy uploader-scoped key', async () => {
    results = [{ data: makeDocumentAttachment({ id: 'doc-1' }), error: null }]

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })

    await uploadDocument(supabase as never, 'user-1', 'company-1', {
      name: 'kvitto.pdf',
      buffer: pdfBuffer(),
      type: 'application/pdf',
    })

    const key = upload.mock.calls[0]![0] as string
    expect(key).toMatch(new RegExp(`^documents/company-1/user-1/${UUID}_kvitto\\.pdf$`))
    // The legacy layout put userId directly under `documents/`, which left
    // company_id out of the RLS-visible path entirely.
    expect(key).not.toMatch(/^documents\/user-1\//)
  })

  it('cleans up the uploaded object via the service-role client when the record insert fails', async () => {
    // The documents bucket is WORM (no DELETE policy): a caller-bound
    // remove() is silently blocked by RLS, so the failed-upload cleanup must
    // run on the service-role client or the object is orphaned forever.
    results = [{ data: null, error: { code: '23514', message: 'insert exploded' } }]

    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    const callerRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload, remove: callerRemove })

    await expect(
      uploadDocument(supabase as never, 'user-1', 'company-1', {
        name: 'kvitto.pdf',
        buffer: pdfBuffer(),
        type: 'application/pdf',
      }),
    ).rejects.toThrow(/Failed to create document record/)

    const uploadedKey = upload.mock.calls[0]![0] as string
    expect(serviceRemove).toHaveBeenCalledWith([uploadedKey])
    expect(callerRemove).not.toHaveBeenCalled()
  })

  // A job that stores files must be able to tell this from a file that was refused (isOutage).
  describe('when storage or the database does not answer', () => {
    const file = () => ({ name: 'kvitto.pdf', buffer: pdfBuffer(), type: 'application/pdf' })
    const METADATA = { journal_entry_id: 'je-1', idempotency_key: 'je-1' }
    const failed = (supabase: ReturnType<typeof makeClient>, metadata: Parameters<typeof uploadDocument>[4] = METADATA) =>
      uploadDocument(supabase as never, 'user-1', 'company-1', file(), metadata).then(
        () => { throw new Error('stored') },
        (error: unknown) => error as Error,
      )

    it.each([
      ['is away', new StorageApiError('Too many connections issued to the database', 429, '429'), true],
      ['refuses the key', new StorageApiError('Invalid key', 400, 'InvalidKey'), false],
    ])('keeps storage\'s own error on the one it throws when storage %s, and writes no row', async (_case, error, away) => {
      const supabase = makeClient({ upload: vi.fn().mockResolvedValue({ data: null, error }) })

      const thrown = await failed(supabase)

      expect(thrown.message).toBe(`Failed to upload document: ${error.message}`)
      expect(isOutage(thrown)).toBe(away)
      expect(supabase.from).not.toHaveBeenCalled()
    })

    it('keeps the code of a dedupe lookup that failed', async () => {
      results = [{ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }]
      const thrown = await failed(makeClient(), { dedupeByContent: true })
      expect(thrown).toMatchObject({ code: '57014', message: expect.stringMatching(/dedupe lookup failed/i) })
    })

    // The row may stand, its answer lost: taking the file away would leave a document without one.
    it.each([...RESOLVER_FAILURES, ['an answer with an empty body', { message: '' }] as const])(
      'keeps the stored file when the insert got no answer: %s',
      async (_case, error) => {
        results = [{ data: null, error }]
        const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
        serviceClientOverride = makeClient({ remove: serviceRemove })

        expect(isOutage(await failed(makeClient()))).toBe(true)
        expect(serviceRemove).not.toHaveBeenCalled()
      },
    )

    it('finds that row on the next try, and takes away only the file no row names', async () => {
      const row = makeDocumentAttachment({ id: 'doc-stands', sha256_hash: await computeSHA256(pdfBuffer()), journal_entry_id: 'je-1' })
      results = [
        { data: null, error: { message: 'TypeError: fetch failed' } }, // the insert, its answer lost
        { data: null, error: { code: '23505', message: 'duplicate key' } }, // the same insert again
        { data: row, error: null }, // the row the first one left
      ]
      const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
      serviceClientOverride = makeClient({ remove: serviceRemove })
      const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
      const supabase = makeClient({ upload })

      await failed(supabase)
      const document = await uploadDocument(supabase as never, 'user-1', 'company-1', file(), METADATA)

      expect(document.id).toBe('doc-stands')
      expect(serviceRemove.mock.calls).toEqual([[[upload.mock.calls[1]![0]]]])
    })

    it('says that the database is away when that row cannot be read back', async () => {
      results = [
        { data: null, error: { code: '23505', message: 'duplicate key' } },
        { data: null, error: { message: 'TypeError: fetch failed' } },
      ]
      expect(isOutage(await failed(makeClient()))).toBe(true)
    })
  })

  it('coalesces concurrent idempotent uploads on one immutable document row', async () => {
    const rows = new Map<string, ReturnType<typeof makeDocumentAttachment>>()
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    let arrivals = 0
    let releaseInserts = () => {}
    const insertBarrier = new Promise<void>((resolve) => {
      releaseInserts = resolve
    })

    const client = {
      from: vi.fn(() => {
        let insertPayload: Record<string, unknown> | null = null
        let queriedId = ''
        const builder: Record<string, unknown> = {}
        builder.insert = vi.fn((payload: Record<string, unknown>) => {
          insertPayload = payload
          return builder
        })
        builder.select = vi.fn(() => builder)
        builder.eq = vi.fn((column: string, value: string) => {
          if (column === 'id') queriedId = value
          return builder
        })
        builder.single = vi.fn(async () => {
          arrivals++
          if (arrivals === 2) releaseInserts()
          await insertBarrier
          const payload = insertPayload as Record<string, unknown>
          const id = payload.id as string
          if (rows.has(id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } }
          }
          const row = makeDocumentAttachment(payload)
          rows.set(id, row)
          return { data: row, error: null }
        })
        builder.maybeSingle = vi.fn(async () => ({
          data: rows.get(queriedId) ?? null,
          error: null,
        }))
        return builder
      }),
      storage: {
        getBucket: vi.fn().mockResolvedValue({ data: { id: 'documents' }, error: null }),
        createBucket: vi.fn().mockResolvedValue({ data: { name: 'documents' }, error: null }),
        from: vi.fn().mockReturnValue({ upload }),
      },
    }

    const handler = vi.fn()
    eventBus.on('document.uploaded', handler)
    const file = { name: 'kvitto.png', buffer: receiptImage('jpeg'), type: 'image/png' }
    const metadata = {
      upload_source: 'api' as const,
      journal_entry_id: 'je-1',
      idempotency_key: 'je-1',
    }

    const documents = await Promise.all([
      uploadDocument(client as never, 'user-1', 'company-1', { ...file, type: 'image/webp' }, metadata),
      uploadDocument(client as never, 'user-1', 'company-1', file, metadata),
    ])

    expect(documents[0].id).toBe(documents[1].id)
    expect(rows.size).toBe(1)
    expect(upload).toHaveBeenCalledTimes(2)
    expect(upload.mock.calls[0]![0]).not.toBe(upload.mock.calls[1]![0])
    expect(serviceRemove).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(1)

    const otherVoucher = await uploadDocument(client as never, 'user-1', 'company-1', file, {
      ...metadata, journal_entry_id: 'je-2', idempotency_key: 'je-2',
    })
    expect(otherVoucher.id).not.toBe(documents[0].id)
    expect(rows.size).toBe(2)

    // A re-run of a verifikat-scoped import recognises exactly the rows it
    // archived itself: same company, same verifikat, same content.
    const archived = rows.get(documents[0].id)!
    expect(await isArchivedForOwnJournalEntry('company-1', archived)).toBe(true)
    expect(await isArchivedForOwnJournalEntry('company-1', rows.get(otherVoucher.id)!)).toBe(true)
    expect(await isArchivedForOwnJournalEntry('company-2', archived)).toBe(false)
    expect(await isArchivedForOwnJournalEntry('company-1', { ...archived, journal_entry_id: 'je-2' })).toBe(false)
    expect(await isArchivedForOwnJournalEntry('company-1', { ...archived, id: crypto.randomUUID() })).toBe(false)
    expect(await isArchivedForOwnJournalEntry('company-1', { ...archived, journal_entry_id: null })).toBe(false)
  })

  it('does not treat a non-unique insert error as an idempotent winner', async () => {
    results = [
      { data: null, error: { code: '42501', message: 'row-level security denied' } },
    ]
    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })
    const supabase = makeClient()

    await expect(
      uploadDocument(
        supabase as never,
        'user-1',
        'company-1',
        {
          name: 'kvitto.pdf',
          buffer: pdfBuffer('retained receipt'),
          type: 'application/pdf',
        },
        { journal_entry_id: 'je-1', idempotency_key: 'je-1' },
      ),
    ).rejects.toThrow('Failed to create document record: row-level security denied')

    expect(supabase.from).toHaveBeenCalledTimes(1)
    expect(serviceRemove).toHaveBeenCalledTimes(1)
  })

  // enforce_period_lock_documents refuses a row on a verifikat in a locked or
  // closed year. v1 answered that 500 (prod 2026-11-16): the thrown error must
  // read as the refusal it is, for every door that classifies it.
  it('throws a verifikat in a locked or closed year as DOC_UPLOAD_PERIOD_LOCKED, keeping the SQLSTATE, and keeps nothing', async () => {
    results = [
      { data: null, error: { code: 'P0001', message: 'Cannot attach documents to entries in a locked/closed fiscal period' } },
    ]
    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })

    const thrown = await uploadDocument(
      supabase as never,
      'user-1',
      'company-1',
      { name: 'kvitto.pdf', buffer: pdfBuffer('closed year receipt'), type: 'application/pdf' },
      { journal_entry_id: 'je-closed' },
    ).then(
      () => null,
      (err: unknown) => err,
    )

    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error & { code?: string }).code).toBe('P0001')
    expect(isPeriodLockRefusal(thrown)).toBe(true)
    expect(classifyError(thrown).code).toBe('DOC_UPLOAD_PERIOD_LOCKED')
    expect(getErrorMessage(thrown)).toBe(getErrorEntry('DOC_UPLOAD_PERIOD_LOCKED')!.message_sv)
    expect(serviceRemove).toHaveBeenCalledWith([upload.mock.calls[0]![0]])
  })
})

describe('uploadDocument: document.uploaded subscribers and the response', () => {
  const file = () => ({ name: 'kvitto.pdf', buffer: pdfBuffer('receipt'), type: 'application/pdf' })
  const stored = () => [{ data: makeDocumentAttachment({ id: 'doc-slow' }), error: null }]

  /** A subscriber that stays pending until the test releases it. */
  function slowHandler() {
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const finished = vi.fn()
    const handler = vi.fn(async () => {
      entered()
      await gate
      finished()
    })
    return { handler, finished, release, started }
  }

  const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  it('awaits subscribers by default: bulk callers rely on the await to pace them', async () => {
    results = stored()
    const slow = slowHandler()
    eventBus.on('document.uploaded', slow.handler)

    let settled = false
    const upload = uploadDocument(makeClient() as never, 'user-1', 'company-1', file()).then((doc) => {
      settled = true
      return doc
    })

    // Wait for the subscriber's explicit start signal before checking settlement.
    await slow.started
    expect(slow.handler).toHaveBeenCalledOnce()
    expect(settled).toBe(false)

    slow.release()
    await upload
    expect(slow.finished).toHaveBeenCalledOnce()
    expect(afterMock).not.toHaveBeenCalled()
  })

  it('deferred: resolves while a slow subscriber is still pending, and the subscriber still runs', async () => {
    results = stored()
    const slow = slowHandler()
    eventBus.on('document.uploaded', slow.handler)

    const doc = await uploadDocument(makeClient() as never, 'user-1', 'company-1', file(), {
      deferUploadedEvent: true,
    })

    // The caller has its row; the subscriber has not finished.
    expect(doc.id).toBe('doc-slow')
    expect(slow.finished).not.toHaveBeenCalled()

    await slow.started
    expect(slow.handler).toHaveBeenCalledOnce()
    expect(slow.handler).toHaveBeenCalledWith(
      expect.objectContaining({
        document: expect.objectContaining({ id: 'doc-slow' }),
        userId: 'user-1',
        companyId: 'company-1',
      }),
    )
    expect(slow.finished).not.toHaveBeenCalled()

    slow.release()
    await drain()
    expect(slow.finished).toHaveBeenCalledOnce()
  })

  it('deferred, inside a request: hands the subscribers to after() and runs nothing before the response', async () => {
    results = stored()
    const handler = vi.fn()
    eventBus.on('document.uploaded', handler)
    const scheduled: Array<() => unknown> = []
    afterMock.mockImplementation((task: () => unknown) => { scheduled.push(task) })

    await uploadDocument(makeClient() as never, 'user-1', 'company-1', file(), {
      deferUploadedEvent: true,
    })
    await drain()

    expect(scheduled).toHaveLength(1)
    expect(handler).not.toHaveBeenCalled()

    await scheduled[0]()
    expect(handler).toHaveBeenCalledOnce()
  })

  it('deferred: a throwing subscriber is logged, does not fail the upload, and does not starve the others', async () => {
    results = stored()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const healthy = vi.fn()
    eventBus.on('document.uploaded', async function extractionHandler() {
      throw new Error('model call failed')
    })
    eventBus.on('document.uploaded', healthy)

    const doc = await uploadDocument(makeClient() as never, 'user-1', 'company-1', file(), {
      deferUploadedEvent: true,
    })
    await drain()

    expect(doc.id).toBe('doc-slow')
    expect(healthy).toHaveBeenCalledOnce()
    const logged = errorSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(logged).toContain('handler failed')
    expect(logged).toContain('document.uploaded')
    expect(logged).toContain('company-1')
    errorSpy.mockRestore()
  })

  it('checks the documents bucket once per process, not once per upload', async () => {
    const service = makeClient()
    serviceClientOverride = service

    for (let i = 0; i < 3; i++) {
      resultIdx = 0
      results = stored()
      await uploadDocument(makeClient() as never, 'user-1', 'company-1', file())
    }

    expect(service.storage.getBucket).toHaveBeenCalledTimes(1)
    expect(service.storage.createBucket).not.toHaveBeenCalled()
  })
})

describe('model-free signed document uploads', () => {
  const company = '11111111-1111-4111-8111-111111111111'
  const user = '22222222-2222-4222-8222-222222222222'
  const uploadId = '33333333-3333-4333-8333-333333333333'

  // crm#1474: complete with only upload_id. The reservation already knows
  // the name: the completed row once completed, the object key before that.
  describe('findPendingDocumentUploadName', () => {
    it('reads the name and stored type off the completed row', async () => {
      results = [{ data: makeDocumentAttachment({ id: uploadId, file_name: 'invoice.pdf', mime_type: 'application/pdf' }), error: null }]
      const list = vi.fn()
      serviceClientOverride = makeClient({ list })

      await expect(findPendingDocumentUploadName(makeClient() as never, company, user, uploadId)).resolves.toEqual({
        fileName: 'invoice.pdf',
        mimeType: 'application/pdf',
      })
      expect(list).not.toHaveBeenCalled()
    })

    it('reads the sanitized name out of the pending object key', async () => {
      results = [{ data: null, error: null }]
      const list = vi.fn().mockResolvedValue({
        data: [{ id: 'obj-1', name: `${uploadId}_Leverant_r_faktura.pdf` }],
        error: null,
      })
      serviceClientOverride = makeClient({ list })

      await expect(findPendingDocumentUploadName(makeClient() as never, company, user, uploadId)).resolves.toEqual({
        fileName: 'Leverant_r_faktura.pdf',
        mimeType: null,
      })
      expect(list).toHaveBeenCalledWith(`documents/${company}/${user}/pending`, { search: `${uploadId}_`, limit: 10 })
      // The name rebuilds the very key the bytes were PUT to.
      expect(buildPendingDocumentStoragePath(company, user, uploadId, 'Leverant_r_faktura.pdf')).toBe(
        `documents/${company}/${user}/pending/${uploadId}_Leverant_r_faktura.pdf`,
      )
    })

    it('falls back to the permanent key, and answers null when no object carries the upload id', async () => {
      results = [{ data: null, error: null }, { data: null, error: null }]
      const list = vi
        .fn()
        .mockResolvedValueOnce({ data: [], error: null })
        .mockResolvedValueOnce({ data: [{ id: 'obj-2', name: `${uploadId}_kvitto.png` }], error: null })
        .mockResolvedValue({ data: [{ id: null, name: `${uploadId}_folder` }], error: null })
      serviceClientOverride = makeClient({ list })

      await expect(findPendingDocumentUploadName(makeClient() as never, company, user, uploadId)).resolves.toEqual({
        fileName: 'kvitto.png',
        mimeType: null,
      })
      expect(list).toHaveBeenLastCalledWith(`documents/${company}/${user}`, { search: `${uploadId}_`, limit: 10 })

      // A folder entry (no id) is not an upload.
      await expect(findPendingDocumentUploadName(makeClient() as never, company, user, uploadId)).resolves.toBeNull()
    })

    it('answers null for an upload id in any other form than the server issues, without a lookup', async () => {
      const client = makeClient()
      const list = vi.fn()
      serviceClientOverride = makeClient({ list })

      for (const given of ['upload-1', `${uploadId}_x`, `x${uploadId}`]) {
        await expect(findPendingDocumentUploadName(client as never, company, user, given)).resolves.toBeNull()
      }
      expect(client.from).not.toHaveBeenCalled()
      expect(list).not.toHaveBeenCalled()
    })
  })

  it('creates a company-scoped signed upload reservation with a two-hour expiry', async () => {
    const now = Date.parse('2026-08-03T10:00:00.000Z')
    const createSignedUploadUrl = vi.fn().mockResolvedValue({
      data: { signedUrl: 'https://storage.example/upload?token=signed' },
      error: null,
    })
    const supabase = makeClient({ createSignedUploadUrl })

    const reservation = await createPendingDocumentUpload(
      supabase as never,
      company,
      user,
      uploadId,
      'Leverantör faktura.pdf',
      now,
    )

    expect(createSignedUploadUrl).toHaveBeenCalledWith(
      `documents/${company}/${user}/pending/${uploadId}_Leverant_r_faktura.pdf`,
      { upsert: false },
    )
    expect(reservation).toEqual({
      uploadId,
      signedUrl: 'https://storage.example/upload?token=signed',
      expiresAt: new Date(now + SIGNED_DOCUMENT_UPLOAD_TTL_MS).toISOString(),
    })
  })

  it('adopts uploaded bytes under the reserved UUID and permanent WORM path', async () => {
    const buffer = pdfBuffer('presigned upload')
    const document = makeDocumentAttachment({
      id: uploadId,
      user_id: user,
      company_id: company,
      file_name: 'invoice.pdf',
      mime_type: 'application/pdf',
      storage_path: buildReservedDocumentStoragePath(company, user, uploadId, 'invoice.pdf'),
      sha256_hash: await computeSHA256(buffer),
    })
    results = [
      { data: null, error: null },
      { data: document, error: null },
    ]

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const download = vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null })
    serviceClientOverride = makeClient({ download, upload })

    const completed = await completePendingDocumentUpload(
      makeClient() as never,
      company,
      user,
      uploadId,
      'invoice.pdf',
      'application/pdf',
    )

    expect(completed.document.id).toBe(uploadId)
    expect(upload).toHaveBeenCalledWith(
      buildReservedDocumentStoragePath(company, user, uploadId, 'invoice.pdf'),
      buffer,
      { contentType: 'application/pdf', upsert: false },
    )
  })

  it('returns the existing immutable document on retry after verifying its hash', async () => {
    const buffer = pdfBuffer('already complete')
    const document = makeDocumentAttachment({
      id: uploadId,
      user_id: user,
      company_id: company,
      file_name: 'invoice.pdf',
      mime_type: 'application/pdf',
      storage_path: buildReservedDocumentStoragePath(company, user, uploadId, 'invoice.pdf'),
      sha256_hash: await computeSHA256(buffer),
    })
    results = [{ data: document, error: null }]

    const move = vi.fn().mockResolvedValue({ data: {}, error: null })
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
      move,
    })

    const completed = await completePendingDocumentUpload(
      makeClient() as never,
      company,
      user,
      uploadId,
      'invoice.pdf',
      'application/pdf',
    )

    expect(completed.document).toEqual(document)
    expect(move).not.toHaveBeenCalled()
  })

  it("holds a finished document against the caller's own check, and leaves it archived", async () => {
    const buffer = new TextEncoder().encode('<!DOCTYPE html><html><body>Hej</body></html>').buffer as ArrayBuffer
    const storagePath = buildReservedDocumentStoragePath(company, user, uploadId, 'x.pdf')
    results = [{
      data: makeDocumentAttachment({
        id: uploadId, user_id: user, company_id: company, file_name: 'x.pdf', mime_type: 'text/html',
        storage_path: storagePath, sha256_hash: await computeSHA256(buffer),
      }),
      error: null,
    }]
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }), remove })
    const refusal = new Error('no underlag')
    const checkBytes = vi.fn().mockRejectedValue(refusal)

    await expect(
      completePendingDocumentUpload(makeClient() as never, company, user, uploadId, 'x.pdf', 'text/html', undefined, { checkBytes }),
    ).rejects.toBe(refusal)

    expect(checkBytes).toHaveBeenCalledWith(buffer, 'text/html')
    expect(remove.mock.calls.flat(2)).not.toContain(storagePath)
  })

  it('removes corrupt pending bytes before rejecting completion', async () => {
    results = [{ data: null, error: null }]
    const pendingPath = buildPendingDocumentStoragePath(company, user, uploadId, 'invoice.pdf')
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob(['not a pdf']), error: null }),
      remove,
    })

    await expect(
      completePendingDocumentUpload(
        makeClient() as never,
        company,
        user,
        uploadId,
        'invoice.pdf',
        'application/pdf',
      ),
    ).rejects.toMatchObject({
      code: 'DOC_UPLOAD_INVALID_CONTENT',
      message: expect.stringMatching(/kunde inte verifieras/),
    })
    expect(remove).toHaveBeenCalledWith([pendingPath])
  })

  it("lets the door's own check refuse the bytes: the pending object goes and nothing is archived", async () => {
    results = [{ data: null, error: null }]
    const pendingPath = buildPendingDocumentStoragePath(company, user, uploadId, 'invoice.pdf')
    const buffer = pdfBuffer('cut off')
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    serviceClientOverride = makeClient({ download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }), remove, upload })
    const client = makeClient()
    const refusal = new Error('no reader opens it')
    const checkBytes = vi.fn().mockRejectedValue(refusal)

    await expect(
      completePendingDocumentUpload(client as never, company, user, uploadId, 'invoice.pdf', 'application/pdf', undefined, { checkBytes }),
    ).rejects.toBe(refusal)

    expect(checkBytes).toHaveBeenCalledWith(buffer, 'application/pdf')
    expect(remove).toHaveBeenCalledWith([pendingPath])
    expect(upload).not.toHaveBeenCalled()
    expect(client.from).toHaveBeenCalledTimes(1) // the look for a finished upload, never an insert
  })

  it('codes an empty pending object as DOC_UPLOAD_EMPTY and removes it', async () => {
    results = [{ data: null, error: null }]
    const pendingPath = buildPendingDocumentStoragePath(company, user, uploadId, 'invoice.pdf')
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([]), error: null }),
      remove,
    })

    await expect(
      completePendingDocumentUpload(makeClient() as never, company, user, uploadId, 'invoice.pdf', 'application/pdf'),
    ).rejects.toMatchObject({ code: 'DOC_UPLOAD_EMPTY' })
    expect(remove).toHaveBeenCalledWith([pendingPath])
  })

  // The insert payload of a completion: from() call #0 is findReservedDocument,
  // #1 the insert (no dedupe lookup in between unless opted in).
  function insertPayloadOf(client: ReturnType<typeof makeClient>, fromIndex: number) {
    const builder = client.from.mock.results[fromIndex]?.value as { insert: ReturnType<typeof vi.fn> }
    return builder.insert.mock.calls[0]?.[0] as Record<string, unknown> | undefined
  }

  it("stamps upload_source 'api' by default (the MCP tools' provenance)", async () => {
    const buffer = pdfBuffer('api upload')
    const document = makeDocumentAttachment({ id: uploadId, sha256_hash: await computeSHA256(buffer) })
    results = [
      { data: null, error: null },
      { data: document, error: null },
    ]
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
    })
    const client = makeClient()

    await completePendingDocumentUpload(client as never, company, user, uploadId, 'invoice.pdf', 'application/pdf')

    expect(insertPayloadOf(client, 1)?.upload_source).toBe('api')
  })

  it("stamps upload_source 'file_upload' for the browser direct-to-storage path", async () => {
    const buffer = pdfBuffer('browser upload')
    const document = makeDocumentAttachment({ id: uploadId, sha256_hash: await computeSHA256(buffer) })
    results = [
      { data: null, error: null },
      { data: document, error: null },
    ]
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
    })
    const client = makeClient()

    await completePendingDocumentUpload(
      client as never,
      company,
      user,
      uploadId,
      'invoice.pdf',
      'application/pdf',
      undefined,
      { uploadSource: 'file_upload' },
    )

    expect(insertPayloadOf(client, 1)?.upload_source).toBe('file_upload')
    // No content-dedupe lookup unless asked for: exactly two from() calls.
    expect(client.from).toHaveBeenCalledTimes(2)
  })

  it('opt-in content dedupe returns the existing document and removes the pending object', async () => {
    const buffer = pdfBuffer('already archived')
    const existingId = '55555555-5555-4555-8555-555555555555'
    const existing = makeDocumentAttachment({
      id: existingId,
      company_id: company,
      sha256_hash: await computeSHA256(buffer),
    })
    results = [
      { data: null, error: null }, // findReservedDocument
      { data: [existing], error: null }, // dedupe lookup
    ]
    const move = vi.fn().mockResolvedValue({ data: {}, error: null })
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
      move,
      remove,
    })
    const client = makeClient()

    const completed = await completePendingDocumentUpload(
      client as never,
      company,
      user,
      uploadId,
      'invoice.pdf',
      'application/pdf',
      undefined,
      { dedupeByContent: true },
    )

    expect(completed.document.id).toBe(existingId)
    expect(completed.document.deduplicated).toBe(true)
    expect(remove).toHaveBeenCalledWith([buildPendingDocumentStoragePath(company, user, uploadId, 'invoice.pdf')])
    expect(move).not.toHaveBeenCalled()
    // findReservedDocument + dedupe lookup, and never an insert
    expect(client.from).toHaveBeenCalledTimes(2)
  })

  it('keeps the SQLSTATE on a rejected document insert so callers can map an RLS denial', async () => {
    const buffer = pdfBuffer('viewer upload')
    results = [
      { data: null, error: null }, // findReservedDocument
      {
        data: null,
        error: {
          code: '42501',
          message: 'new row violates row-level security policy for table "document_attachments"',
        },
      },
      { data: null, error: null }, // concurrent-completion check
    ]
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
      remove,
    })

    await expect(
      completePendingDocumentUpload(makeClient() as never, company, user, uploadId, 'invoice.pdf', 'application/pdf'),
    ).rejects.toMatchObject({ code: '42501' })
    // Another completion can still reference the shared permanent key.
    // Retain it for retry rather than deleting a concurrent winner's bytes.
    expect(remove).not.toHaveBeenCalled()
  })

  it('codes a missing or expired reservation as DOCUMENT_UPLOAD_NOT_FOUND', async () => {
    results = [{ data: null, error: null }]
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: null, error: { message: 'Object not found' } }),
    })

    await expect(
      completePendingDocumentUpload(makeClient() as never, company, user, uploadId, 'invoice.pdf', 'application/pdf'),
    ).rejects.toMatchObject({ code: 'DOCUMENT_UPLOAD_NOT_FOUND' })
  })

  it('cleans only expired pending objects in a bounded company and user prefix', async () => {
    const now = Date.parse('2026-08-03T10:00:00.000Z')
    const remove = vi.fn().mockResolvedValue({ data: [], error: null })
    const list = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'old-object',
          name: `${uploadId}_old.pdf`,
          created_at: new Date(now - PENDING_DOCUMENT_UPLOAD_RETENTION_MS - 1).toISOString(),
        },
        {
          id: 'new-object',
          name: `${uploadId}_new.pdf`,
          created_at: new Date(now - 60_000).toISOString(),
        },
      ],
      error: null,
    })
    serviceClientOverride = makeClient({ list, remove })

    const removed = await cleanupExpiredPendingDocumentUploads(company, user, now)

    // Name order: storage.search serves it from the (bucket_id, name) index;
    // a created_at sort scans every object in the bucket.
    expect(list).toHaveBeenCalledWith(`documents/${company}/${user}/pending`, {
      limit: 100,
      offset: 0,
      sortBy: { column: 'name', order: 'asc' },
    })
    expect(remove).toHaveBeenCalledWith([
      `documents/${company}/${user}/pending/${uploadId}_old.pdf`,
    ])
    expect(removed).toBe(1)
  })
})

describe('createNewVersion', () => {
  it('increments version and supersedes previous', async () => {
    const current = makeDocumentAttachment({
      id: 'doc-1',
      version: 1,
      is_current_version: true,
      original_id: null,
    })
    const newVersion = makeDocumentAttachment({
      id: 'doc-2',
      version: 2,
      is_current_version: true,
      original_id: 'doc-1',
    })

    results = [
      { data: { company_id: 'company-1' }, error: null }, // resolve owning company
      { data: current, error: null },                     // create_document_version RPC
      { data: newVersion, error: null },                  // fetch new version row
    ]

    const supabase = makeClient()
    const result = await createNewVersion(supabase as never, 'user-1', 'doc-1', {
      name: 'test-v2.pdf',
      buffer: pdfBuffer('new content'),
      type: 'application/pdf',
    })

    expect(result.version).toBe(2)
    expect(result.original_id).toBe('doc-1')
    expect(result.is_current_version).toBe(true)
  })

  it('writes the new version under the ORIGINAL document company prefix', async () => {
    results = [
      { data: { company_id: 'company-1' }, error: null },
      { data: 'doc-2', error: null },
      { data: makeDocumentAttachment({ id: 'doc-2', version: 2 }), error: null },
    ]

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })

    await createNewVersion(supabase as never, 'user-1', 'doc-1', {
      name: 'test-v2.pdf',
      buffer: pdfBuffer('new content'),
      type: 'application/pdf',
    })

    expect(upload.mock.calls[0]![0]).toMatch(
      new RegExp(`^documents/company-1/user-1/${UUID}_test-v2\\.pdf$`),
    )
  })

  it('throws a failed read of the original as the read, not as "not found", and uploads nothing', async () => {
    results = [{ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }]

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })

    const err = await createNewVersion(supabase as never, 'user-1', 'doc-1', {
      name: 'test-v2.pdf',
      buffer: pdfBuffer('new content'),
      type: 'application/pdf',
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: '57014' })
    expect((err as Error).message).not.toMatch(/not found/)
    expect(upload).not.toHaveBeenCalled()
  })

  it('refuses to upload when the original document cannot be resolved', async () => {
    results = [{ data: null, error: null }]

    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload })

    await expect(
      createNewVersion(supabase as never, 'user-1', 'doc-missing', {
        name: 'test-v2.pdf',
        buffer: pdfBuffer('new content'),
        type: 'application/pdf',
      }),
    ).rejects.toThrow(/original document not found/)
    expect(upload).not.toHaveBeenCalled()
  })

  it('keeps the uploaded object when the version RPC got no answer: the version may stand', async () => {
    results = [
      { data: { company_id: 'company-1' }, error: null },  // resolve owning company
      { data: null, error: { message: 'TypeError: fetch failed' } },  // create_document_version RPC
    ]
    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    await expect(
      createNewVersion(makeClient() as never, 'user-1', 'doc-1', {
        name: 'test-v2.pdf',
        buffer: pdfBuffer('new content'),
        type: 'application/pdf',
      }),
    ).rejects.toThrow(/Failed to create new version/)
    expect(serviceRemove).not.toHaveBeenCalled()
  })

  it('cleans up the uploaded object via the service-role client when the version RPC fails', async () => {
    results = [
      { data: { company_id: 'company-1' }, error: null },  // resolve owning company
      { data: null, error: { code: 'P0001', message: 'rpc exploded' } },  // create_document_version RPC
    ]

    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    const callerRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const supabase = makeClient({ upload, remove: callerRemove })

    await expect(
      createNewVersion(supabase as never, 'user-1', 'doc-1', {
        name: 'test-v2.pdf',
        buffer: pdfBuffer('new content'),
        type: 'application/pdf',
      }),
    ).rejects.toThrow(/Failed to create new version: rpc exploded/)

    // WORM bucket: the cleanup must go through the service-role client, not
    // the caller-bound client (whose remove() RLS silently blocks).
    const uploadedKey = upload.mock.calls[0]![0] as string
    expect(serviceRemove).toHaveBeenCalledWith([uploadedKey])
    expect(callerRemove).not.toHaveBeenCalled()
  })
})

describe('a storage key of its own for every upload', () => {
  // The documents bucket refuses a key that already holds an object
  // (upsert: false), with this message.
  function storageThatRefusesATakenKey() {
    const stored = new Set<string>()
    const upload = vi.fn().mockImplementation(async (key: string) => {
      if (stored.has(key)) return { data: null, error: { message: 'The resource already exists' } }
      stored.add(key)
      return { data: {}, error: null }
    })
    return { stored, upload }
  }

  it('uploadDocument stores two files of one name taken in at the same millisecond', async () => {
    // Two deliveries of one mail took the same attachment in at the same
    // instant: the second was refused, and the mail lost the attachment.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1767000000000)
    try {
      const { stored, upload } = storageThatRefusesATakenKey()
      results = [
        { data: makeDocumentAttachment({ id: 'doc-1' }), error: null },
        { data: makeDocumentAttachment({ id: 'doc-2' }), error: null },
      ]
      const supabase = makeClient({ upload })
      const file = (payload: string) => ({ name: 'faktura.pdf', buffer: pdfBuffer(payload), type: 'application/pdf' })

      const first = await uploadDocument(supabase as never, 'user-1', 'company-1', file('one'))
      const second = await uploadDocument(supabase as never, 'user-1', 'company-1', file('two'))

      expect([first.id, second.id]).toEqual(['doc-1', 'doc-2'])
      expect(stored.size).toBe(2)
      const rows = supabase.from.mock.results.map((r) => r.value.insert.mock.calls[0]![0] as { storage_path: string })
      expect(new Set(rows.map((row) => row.storage_path))).toEqual(stored)
    } finally {
      clock.mockRestore()
    }
  })

  it('createNewVersion stores two versions of one name taken in at the same millisecond', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1767000000000)
    try {
      const { stored, upload } = storageThatRefusesATakenKey()
      results = [
        { data: { company_id: 'company-1' }, error: null },
        { data: 'doc-2', error: null },
        { data: makeDocumentAttachment({ id: 'doc-2', version: 2 }), error: null },
        { data: { company_id: 'company-1' }, error: null },
        { data: 'doc-4', error: null },
        { data: makeDocumentAttachment({ id: 'doc-4', version: 2 }), error: null },
      ]
      const supabase = makeClient({ upload })
      const file = (payload: string) => ({ name: 'avtal.pdf', buffer: pdfBuffer(payload), type: 'application/pdf' })

      const first = await createNewVersion(supabase as never, 'user-1', 'doc-1', file('one'))
      const second = await createNewVersion(supabase as never, 'user-1', 'doc-3', file('two'))

      expect([first.id, second.id]).toEqual(['doc-2', 'doc-4'])
      expect(stored.size).toBe(2)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('storage key layout helpers', () => {
  const company = '11111111-1111-4111-8111-111111111111'
  const user = '22222222-2222-4222-8222-222222222222'

  it('builds a company-scoped key and sanitizes the filename', () => {
    // sanitizeFileName replaces non-ASCII with '_', collapses runs, and trims
    // leading/trailing underscores: "Kvitto å ä ö" ends up as "Kvitto".
    expect(buildDocumentStoragePath(company, user, 'Kvitto å ä ö.pdf')).toMatch(
      new RegExp(`^documents/${company}/${user}/${UUID}_Kvitto\\.pdf$`),
    )
    expect(buildDocumentStoragePath(company, user, 'faktura 2026-05.pdf')).toMatch(
      new RegExp(`^documents/${company}/${user}/${UUID}_faktura_2026-05\\.pdf$`),
    )
  })

  it('builds a different key every time, whatever the name and the moment', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1767000000000)
    try {
      const keys = Array.from({ length: 50 }, () => buildDocumentStoragePath(company, user, 'faktura.pdf'))
      expect(new Set(keys).size).toBe(keys.length)
    } finally {
      clock.mockRestore()
    }
  })

  it('builds deterministic pending and permanent keys for a reserved upload', () => {
    const uploadId = '33333333-3333-4333-8333-333333333333'
    expect(buildPendingDocumentStoragePath(company, user, uploadId, 'faktura 1.pdf')).toBe(
      `documents/${company}/${user}/pending/${uploadId}_faktura_1.pdf`,
    )
    expect(buildReservedDocumentStoragePath(company, user, uploadId, 'faktura 1.pdf')).toBe(
      `documents/${company}/${user}/${uploadId}_faktura_1.pdf`,
    )
  })

  it('builds a pending or permanent key only for an upload id in the form the server issues', () => {
    const uploadId = '33333333-3333-4333-8333-333333333333'
    const outcome = (build: () => string): unknown => {
      try {
        return { built: build() }
      } catch (error) {
        return error
      }
    }
    for (const given of ['upload-1', '', `${uploadId} `, `${uploadId}_x`, `${uploadId}/x`, `x${uploadId}`]) {
      for (const build of [buildPendingDocumentStoragePath, buildReservedDocumentStoragePath]) {
        expect(outcome(() => build(company, user, given, 'faktura.pdf'))).toMatchObject({
          code: 'DOCUMENT_UPLOAD_NOT_FOUND',
        })
      }
    }
  })

  it('re-exports the stored-key rule of storage-key.ts', () => {
    // The rule's own cases are in storage-key.test.ts; the service keeps its exports.
    const legacy = `documents/${user}/1_a.pdf`
    const scoped = `documents/${company}/${user}/1_a.pdf`
    expect(documentStoragePathCandidates(legacy, company)).toEqual([legacy, scoped])
    expect(documentStoragePathCandidates(scoped, company)).toEqual([scoped])
    // A key outside the documents/ root (the MCP audit-package keys) is never a document's.
    expect(documentStoragePathCandidates(`${user}/audit-packages/1_archive.zip`, company)).toEqual([])
  })
})

describe('dual-layout read helpers', () => {
  const company = 'company-1'
  const user = 'user-1'
  const legacy = `documents/${user}/1_a.pdf`
  const scoped = `documents/${company}/${user}/1_a.pdf`

  it('downloadDocumentObject falls back to the company-scoped key', async () => {
    const download = vi.fn(async (path: string) =>
      path === scoped
        ? { data: new Blob(['ok']), error: null }
        : { data: null, error: { message: 'Object not found' } },
    )
    const supabase = makeClient({ download })

    const result = await downloadDocumentObject(supabase as never, legacy, company)

    expect(result.blob).not.toBeNull()
    expect(result.resolvedPath).toBe(scoped)
    expect(download).toHaveBeenCalledTimes(2)
    expect(download.mock.calls[0]![0]).toBe(legacy)
  })

  it('downloadDocumentObject never falls back from a company-scoped key to another folder', async () => {
    const download = vi.fn(async (path: string) =>
      path === legacy
        ? { data: new Blob(['ok']), error: null }
        : { data: null, error: { message: 'Object not found' } },
    )
    const supabase = makeClient({ download })

    const result = await downloadDocumentObject(supabase as never, scoped, company)
    expect(result.resolvedPath).toBeNull()
    expect(download.mock.calls.map((call) => call[0])).toEqual([scoped])
  })

  it('downloadDocumentObject reports the stored-pointer error when both fail', async () => {
    const download = vi.fn(async (path: string) => ({
      data: null,
      error: { message: `missing:${path}` },
    }))
    const supabase = makeClient({ download })

    const result = await downloadDocumentObject(supabase as never, legacy, company)
    expect(result.blob).toBeNull()
    expect(result.resolvedPath).toBeNull()
    expect(result.error?.message).toBe(`missing:${legacy}`)
    // Every key's answer, for a caller that must know all of them said "not found".
    expect(result.errors.map((e) => e.message)).toEqual([`missing:${legacy}`, `missing:${scoped}`])
  })
})

/**
 * The pin reads deleteDocument() makes after the document row
 * (readDocumentDeletePins, in its order): supplier invoices, expense claims,
 * bank transactions, inbox items by file, inbox items by received Peppol XML,
 * signing requests, then open employee expense reports.
 */
function pinResults(pins: {
  supplierInvoice?: boolean
  expenseClaim?: boolean
  bankTransaction?: boolean
  inboxFile?: Array<{ created_journal_entry_id: string | null; created_supplier_invoice_id: string | null; [column: string]: unknown }>
  inboxXml?: Array<{ created_journal_entry_id: string | null; created_supplier_invoice_id: string | null; [column: string]: unknown }>
  signingRequest?: boolean
  expenseReport?: boolean
} = {}): Array<{ data: unknown; error: null }> {
  return [
    { data: pins.supplierInvoice ? [{ id: 'si-1' }] : [], error: null },
    { data: pins.expenseClaim ? [{ id: 'ec-1' }] : [], error: null },
    { data: pins.bankTransaction ? [{ id: 'tx-1' }] : [], error: null },
    { data: pins.inboxFile ?? [], error: null },
    { data: pins.inboxXml ?? [], error: null },
    { data: pins.signingRequest ? [{ id: 'sr-1', status: 'open' }] : [], error: null },
    { data: pins.expenseReport ? [{ document_id: 'doc-1' }] : [], error: null },
  ]
}

const LOOSE_DOC = {
  data: { id: 'doc-1', file_name: 'a.pdf', storage_path: 'documents/user-1/1_a.pdf', journal_entry_id: null, journal_entry_line_id: null, user_id: 'user-1' },
  error: null,
}

describe('deleteDocument', () => {
  it('removes BOTH key layouts via the service-role client so no readable orphan copy survives', async () => {
    const company = 'company-1'
    const legacy = 'documents/user-1/1_a.pdf'

    results = [
      {
        data: {
          id: 'doc-1',
          file_name: 'a.pdf',
          storage_path: legacy,
          journal_entry_id: null,
          user_id: 'user-1',
        },
        error: null,
      },
      ...pinResults(),
      { data: null, error: null }, // delete
    ]

    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    const callerRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    const supabase = makeClient({ remove: callerRemove })

    const result = await deleteDocument(supabase as never, company, 'doc-1')

    expect(result.ok).toBe(true)
    expect(serviceRemove).toHaveBeenCalledWith([legacy, `documents/${company}/user-1/1_a.pdf`, `previews/${company}/doc-1-v1.jpg`])
    // The documents bucket is WORM (no DELETE policy on storage.objects): a
    // caller-bound remove() is silently blocked by RLS and reports success
    // without deleting, so it must never be used for the removal.
    expect(callerRemove).not.toHaveBeenCalled()
  })

  it('does not touch storage when the company-filtered fetch finds nothing (authz-first)', async () => {
    results = [{ data: null, error: null }]

    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    const result = await deleteDocument(makeClient() as never, 'company-1', 'doc-1')

    expect(result).toMatchObject({ ok: false, reason: 'not_found', status: 404 })
    expect(serviceRemove).not.toHaveBeenCalled()
  })

  it('refuses to delete a document linked to a journal entry (BFL 7 kap 2§)', async () => {
    results = [
      {
        data: {
          id: 'doc-1',
          file_name: 'a.pdf',
          storage_path: 'documents/user-1/1_a.pdf',
          journal_entry_id: 'entry-1',
          user_id: 'user-1',
        },
        error: null,
      },
    ]

    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    const callerRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    const supabase = makeClient({ remove: callerRemove })

    const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

    expect(result).toMatchObject({ ok: false, reason: 'linked_to_entry', status: 409 })
    expect(callerRemove).not.toHaveBeenCalled()
    expect(serviceRemove).not.toHaveBeenCalled()
  })

  // The two refusals block_document_deletion() raises, verbatim (prod's text
  // spells the law without ö).
  it.each([
    'Cannot delete document linked to a posted journal entry (Bokforingslagen)',
    'Cannot delete document within 7-year retention period (expires 2032-12-31)',
  ])('keeps the storage objects when the DB row delete is blocked by the trigger: %s', async (message) => {
    results = [
      {
        data: {
          id: 'doc-1',
          file_name: 'a.pdf',
          storage_path: 'documents/user-1/1_a.pdf',
          journal_entry_id: null,
          user_id: 'user-1',
        },
        error: null,
      },
      ...pinResults(),
      { data: null, error: { message } },
    ]

    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })

    const result = await deleteDocument(makeClient() as never, 'company-1', 'doc-1')

    expect(result).toMatchObject({ ok: false, reason: 'linked_to_entry', status: 409 })
    expect(serviceRemove).not.toHaveBeenCalled()
  })

  // crm#230: every record that holds a document is refused here, the one rule
  // behind the dashboard, v1 and MCP deletes, not only in what Arkiv offers.
  it.each([
    {
      pin: 'the underlag of a registered supplier invoice',
      pins: { supplierInvoice: true },
      code: 'DOC_DELETE_SUPPLIER_INVOICE_UNDERLAG',
      block: 'supplier_invoice',
      says: 'leverantörsfaktura',
    },
    { pin: 'the underlag of an utlägg', pins: { expenseClaim: true }, code: 'DOC_DELETE_EXPENSE_CLAIM_UNDERLAG', block: 'expense_claim', says: 'utlägg' },
    {
      pin: 'the receipt of an expense an employee sent in',
      pins: { expenseReport: true },
      code: 'DOC_DELETE_EXPENSE_REPORT_RECEIPT',
      block: 'expense_report',
      says: 'anställd',
    },
    {
      pin: 'the file of an inbox item booked through a verifikat',
      pins: { inboxFile: [{ created_journal_entry_id: 'je-1', created_supplier_invoice_id: null }] },
      code: 'DOC_DELETE_BOOKED_INBOX_ITEM',
      block: 'booked_inbox_item',
      says: 'mottagen faktura',
    },
    {
      pin: 'the received Peppol XML of an e-invoice turned into a supplier invoice',
      pins: { inboxXml: [{ created_journal_entry_id: null, created_supplier_invoice_id: 'si-1' }] },
      code: 'DOC_DELETE_BOOKED_INBOX_ITEM',
      block: 'booked_inbox_item',
      says: 'i det skick det togs emot',
    },
    {
      pin: 'the underlag of a bank transaction',
      pins: { bankTransaction: true },
      code: 'DOCUMENT_DELETE_BLOCKED_BY_TRANSACTION',
      block: 'bank_transaction',
      says: 'banktransaktion',
    },
  ])('refuses $pin with a 409 and a Swedish sentence, deleting nothing', async ({ pins, code, block, says }) => {
    results = [LOOSE_DOC, ...pinResults(pins)]
    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })
    const supabase = makeClient()

    const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

    expect(result).toMatchObject({ ok: false, reason: 'pinned', status: 409, code, block })
    expect(result.ok === false && result.message).toContain(says)
    // Six reads (the row and its five pins), and no delete was ever built.
    const builders = supabase.from.mock.results.map((r) => r.value as { delete: ReturnType<typeof vi.fn> })
    expect(builders.every((b) => b.delete.mock.calls.length === 0)).toBe(true)
    expect(serviceRemove).not.toHaveBeenCalled()
  })

  it('reads the pins scoped to the company, with the Peppol XML read through channel_context', async () => {
    results = [LOOSE_DOC, ...pinResults(), { data: null, error: null }]
    serviceClientOverride = makeClient()
    const supabase = makeClient()

    const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

    expect(result.ok).toBe(true)
    const tables = supabase.from.mock.calls.map((c) => c[0])
    expect(tables).toEqual([
      'document_attachments',
      'supplier_invoices',
      'expense_claims',
      'transactions',
      'invoice_inbox_items',
      'invoice_inbox_items',
      'signing_requests',
      'employee_expense_reports',
      'document_attachments',
    ])
    const eqs = (i: number) => (supabase.from.mock.results[i].value as { eq: ReturnType<typeof vi.fn> }).eq.mock.calls
    for (const i of [1, 2, 3, 4, 5, 7]) expect(eqs(i)).toContainEqual(['company_id', 'company-1'])
    expect(eqs(5)).toContainEqual(['channel_context->>peppol_xml_document_id', 'doc-1'])
  })

  it('lets the files of an inbox item that was never booked go', async () => {
    results = [LOOSE_DOC, ...pinResults({ inboxFile: [{ created_journal_entry_id: null, created_supplier_invoice_id: null }] }), { data: null, error: null }]
    serviceClientOverride = makeClient()

    const result = await deleteDocument(makeClient() as never, 'company-1', 'doc-1')

    expect(result.ok).toBe(true)
  })

  // crm#1565: the foreign key only nulled the item's document_id, so a
  // "Väntar på dig" item with a reading and no underlag stayed behind.
  describe('the inbox item the document alone stood for', () => {
    const ITEM = {
      id: 'item-1',
      document_id: 'doc-1',
      peppol_xml_document_id: null,
      matched_transaction_id: null,
      created_journal_entry_id: null,
      created_supplier_invoice_id: null,
    }
    type Builder = { delete: ReturnType<typeof vi.fn>; eq: ReturnType<typeof vi.fn>; in: ReturnType<typeof vi.fn>; is: ReturnType<typeof vi.fn> }
    const deletesOn = (supabase: ReturnType<typeof makeClient>, table: string) =>
      supabase.from.mock.calls
        .map((c, i) => ({ table: c[0] as string, b: supabase.from.mock.results[i].value as Builder }))
        .filter((x) => x.table === table && x.b.delete.mock.calls.length > 0)
        .map((x) => x.b)

    it('goes with the document, after it, with the rule repeated as guards', async () => {
      results = [LOOSE_DOC, ...pinResults({ inboxFile: [ITEM] }), { data: null, error: null }, { data: null, error: null }]
      serviceClientOverride = makeClient()
      const supabase = makeClient()

      const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

      expect(result).toMatchObject({ ok: true, discardedInboxItemIds: ['item-1'] })
      const tables = supabase.from.mock.calls.map((c) => c[0])
      expect(tables.slice(-2)).toEqual(['document_attachments', 'invoice_inbox_items'])
      const [inboxDelete] = deletesOn(supabase, 'invoice_inbox_items')
      expect(inboxDelete.eq.mock.calls).toContainEqual(['company_id', 'company-1'])
      expect(inboxDelete.in.mock.calls).toEqual([['id', ['item-1']]])
      expect(inboxDelete.is.mock.calls).toEqual([
        ['document_id', null],
        ['created_journal_entry_id', null],
        ['created_supplier_invoice_id', null],
        ['matched_transaction_id', null],
      ])
    })

    it('keeps an e-invoice item that still has its received XML: only the document goes', async () => {
      results = [LOOSE_DOC, ...pinResults({ inboxFile: [{ ...ITEM, peppol_xml_document_id: 'doc-xml' }] }), { data: null, error: null }]
      serviceClientOverride = makeClient()
      const supabase = makeClient()

      const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

      expect(result).toMatchObject({ ok: true, discardedInboxItemIds: [] })
      expect(deletesOn(supabase, 'document_attachments')).toHaveLength(1)
      expect(deletesOn(supabase, 'invoice_inbox_items')).toHaveLength(0)
    })

    it('keeps the item when the document cannot go: a verifikat holds it (BFL 7 kap 2 §)', async () => {
      results = [{ data: { ...LOOSE_DOC.data, journal_entry_id: 'entry-1' }, error: null }]
      serviceClientOverride = makeClient()
      const supabase = makeClient()

      const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

      expect(result).toMatchObject({ ok: false, reason: 'linked_to_entry', block: 'verifikat', status: 409 })
      expect(deletesOn(supabase, 'document_attachments')).toHaveLength(0)
      expect(deletesOn(supabase, 'invoice_inbox_items')).toHaveLength(0)
    })

    it('keeps the item when the database trigger refuses the document delete', async () => {
      results = [LOOSE_DOC, ...pinResults({ inboxFile: [ITEM] }), { data: null, error: { message: 'Cannot delete document linked to a posted journal entry (Bokforingslagen)' } }]
      serviceClientOverride = makeClient()
      const supabase = makeClient()

      const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

      expect(result).toMatchObject({ ok: false, reason: 'linked_to_entry' })
      expect(deletesOn(supabase, 'invoice_inbox_items')).toHaveLength(0)
    })

    it('still answers the document delete as done when the item cannot be removed', async () => {
      results = [LOOSE_DOC, ...pinResults({ inboxFile: [ITEM] }), { data: null, error: null }, { data: null, error: { message: 'boom', code: '57014' } }]
      serviceClientOverride = makeClient()

      const result = await deleteDocument(makeClient() as never, 'company-1', 'doc-1')

      expect(result).toMatchObject({ ok: true, discardedInboxItemIds: ['item-1'] })
    })
  })

  it('throws, deleting nothing, when a pin cannot be read: an unknown pin is never free', async () => {
    results = [LOOSE_DOC, { data: null, error: { message: 'statement timeout', code: '57014' } }, ...pinResults().slice(1)]
    const serviceRemove = vi.fn().mockResolvedValue({ data: [], error: null })
    serviceClientOverride = makeClient({ remove: serviceRemove })
    const supabase = makeClient()

    await expect(deleteDocument(supabase as never, 'company-1', 'doc-1')).rejects.toMatchObject({ code: '57014' })
    expect(supabase.from).toHaveBeenCalledTimes(7)
    expect(serviceRemove).not.toHaveBeenCalled()
  })

  it('reads no pins for a document a verifikat line holds', async () => {
    results = [{ data: { ...LOOSE_DOC.data, journal_entry_line_id: 'line-1' }, error: null }]
    const supabase = makeClient()

    const result = await deleteDocument(supabase as never, 'company-1', 'doc-1')

    expect(result).toMatchObject({ ok: false, reason: 'linked_to_entry', code: 'DOC_DELETE_LINKED', block: 'verifikat' })
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })
})

describe('validated mime type persistence (stored type is what the bytes are)', () => {
  const company = '11111111-1111-4111-8111-111111111111'
  const user = '22222222-2222-4222-8222-222222222222'
  const uploadId = '33333333-3333-4333-8333-333333333333'

  // 16-byte ISO-BMFF ftyp box with the given major brand (see the HEIC tests).
  const isoBmff = (brand: string): ArrayBuffer => {
    const bytes = new Uint8Array(16)
    bytes[3] = 16
    bytes.set([0x66, 0x74, 0x79, 0x70], 4)
    bytes.set(new TextEncoder().encode(brand), 8)
    return bytes.buffer as ArrayBuffer
  }
  const pngBytes = (): ArrayBuffer =>
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer as ArrayBuffer
  const textBytes = (text: string): ArrayBuffer => {
    const bytes = new TextEncoder().encode(text)
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }

  function insertPayloadOf(client: ReturnType<typeof makeClient>, fromIndex: number) {
    const builder = client.from.mock.results[fromIndex]?.value as { insert: ReturnType<typeof vi.fn> }
    return builder.insert.mock.calls[0]?.[0] as Record<string, unknown> | undefined
  }

  describe('resolveStoredMimeType', () => {
    it('returns the sniffed type for binary formats, including the HEIC/HEIF family swap', () => {
      expect(resolveStoredMimeType(pdfBuffer(), 'application/pdf')).toBe('application/pdf')
      expect(resolveStoredMimeType(pngBytes(), 'image/png')).toBe('image/png')
      expect(resolveStoredMimeType(isoBmff('heic'), 'image/heif')).toBe('image/heic')
      expect(resolveStoredMimeType(isoBmff('mif1'), 'image/heic')).toBe('image/heif')
    })

    it('keeps the declared type for the shape-checked text formats (no magic number)', () => {
      expect(resolveStoredMimeType(textBytes('<?xml version="1.0"?><Invoice/>'), 'application/xml')).toBe('application/xml')
      expect(resolveStoredMimeType(textBytes('<?xml version="1.0"?><Invoice/>'), 'text/xml')).toBe('text/xml')
      expect(resolveStoredMimeType(textBytes('<!doctype html><html></html>'), 'text/html')).toBe('text/html')
      expect(resolveStoredMimeType(textBytes('<?xml version="1.0"?><html/>'), 'application/xhtml+xml')).toBe('application/xhtml+xml')
      expect(resolveStoredMimeType(textBytes('{"a":1}'), 'application/json')).toBe('application/json')
    })

    it('sniffs an undeclared type and stores null rather than an unverified string', () => {
      expect(resolveStoredMimeType(pdfBuffer(), undefined)).toBe('application/pdf')
      expect(resolveStoredMimeType(pdfBuffer(), '')).toBe('application/pdf')
      expect(resolveStoredMimeType(textBytes('just text'), undefined)).toBeNull()
    })
  })

  it('uploadDocument stores and stamps the sniffed type, not the declared one', async () => {
    results = [{ data: makeDocumentAttachment({ id: 'doc-1' }), error: null }]
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const client = makeClient({ upload })

    await uploadDocument(client as never, 'user-1', 'company-1', {
      name: 'IMG_0001.heif',
      buffer: isoBmff('heic'),
      type: 'image/heif',
    })

    expect(insertPayloadOf(client, 0)?.mime_type).toBe('image/heic')
    expect((upload.mock.calls[0]?.[2] as { contentType: string }).contentType).toBe('image/heic')
  })

  it('uploadDocument sniffs an undeclared type instead of storing null for a real PDF', async () => {
    results = [{ data: makeDocumentAttachment({ id: 'doc-1' }), error: null }]
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const client = makeClient({ upload })

    await uploadDocument(client as never, 'user-1', 'company-1', {
      name: 'kvitto.pdf',
      buffer: pdfBuffer('undeclared'),
    })

    expect(insertPayloadOf(client, 0)?.mime_type).toBe('application/pdf')
    expect((upload.mock.calls[0]?.[2] as { contentType: string }).contentType).toBe('application/pdf')
  })

  it('completePendingDocumentUpload persists the sniffed type', async () => {
    const buffer = isoBmff('heic')
    const document = makeDocumentAttachment({
      id: uploadId,
      mime_type: 'image/heic',
      sha256_hash: await computeSHA256(buffer),
    })
    results = [
      { data: null, error: null },
      { data: document, error: null },
    ]
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
    })
    const client = makeClient()

    await completePendingDocumentUpload(client as never, company, user, uploadId, 'IMG_0001.heif', 'image/heif')

    expect(insertPayloadOf(client, 1)?.mime_type).toBe('image/heic')
  })

  it('completePendingDocumentUpload retry accepts the stored family member for the declared one', async () => {
    const buffer = isoBmff('heic')
    const document = makeDocumentAttachment({
      id: uploadId,
      user_id: user,
      company_id: company,
      file_name: 'IMG_0001.heif',
      mime_type: 'image/heic',
      storage_path: buildReservedDocumentStoragePath(company, user, uploadId, 'IMG_0001.heif'),
      sha256_hash: await computeSHA256(buffer),
    })
    results = [{ data: document, error: null }]
    const move = vi.fn().mockResolvedValue({ data: {}, error: null })
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
      move,
    })

    const completed = await completePendingDocumentUpload(
      makeClient() as never,
      company,
      user,
      uploadId,
      'IMG_0001.heif',
      'image/heif',
    )

    expect(completed.document).toEqual(document)
    expect(move).not.toHaveBeenCalled()
  })

  it('completePendingDocumentUpload retry reads no completed row whose key is not inside the company', async () => {
    const buffer = isoBmff('heic')
    const document = makeDocumentAttachment({
      id: uploadId,
      user_id: user,
      company_id: company,
      file_name: 'IMG_0001.heif',
      mime_type: 'image/heic',
      storage_path: 'documents/another-company/user-9/IMG_0001.heif',
      sha256_hash: await computeSHA256(buffer),
    })
    results = [{ data: document, error: null }]
    const download = vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null })
    serviceClientOverride = makeClient({ download })

    await expect(
      completePendingDocumentUpload(makeClient() as never, company, user, uploadId, 'IMG_0001.heif', 'image/heif'),
    ).rejects.toThrow(/Failed to read completed document upload/)
    expect(download).not.toHaveBeenCalled()
  })

  it('completePendingDocumentUpload retry still rejects a genuinely different stored type', async () => {
    const buffer = isoBmff('heic')
    const document = makeDocumentAttachment({
      id: uploadId,
      file_name: 'IMG_0001.heif',
      mime_type: 'image/jpeg',
      sha256_hash: await computeSHA256(buffer),
    })
    results = [{ data: document, error: null }]
    serviceClientOverride = makeClient({
      download: vi.fn().mockResolvedValue({ data: new Blob([buffer]), error: null }),
    })

    await expect(
      completePendingDocumentUpload(makeClient() as never, company, user, uploadId, 'IMG_0001.heif', 'image/heif'),
    ).rejects.toThrow(/different file metadata/)
  })

  it('createNewVersion passes the sniffed type to the versioning RPC and the storage object', async () => {
    results = [
      { data: { company_id: 'company-1' }, error: null },
      { data: 'doc-2', error: null },
      { data: makeDocumentAttachment({ id: 'doc-2', version: 2 }), error: null },
    ]
    const upload = vi.fn().mockResolvedValue({ data: {}, error: null })
    const client = makeClient({ upload })

    await createNewVersion(client as never, 'user-1', 'doc-1', {
      name: 'IMG_0002.heif',
      buffer: isoBmff('heic'),
      type: 'image/heif',
    })

    expect((client.rpc.mock.calls[0]?.[1] as { p_mime_type: string }).p_mime_type).toBe('image/heic')
    expect((upload.mock.calls[0]?.[2] as { contentType: string }).contentType).toBe('image/heic')
  })
})
