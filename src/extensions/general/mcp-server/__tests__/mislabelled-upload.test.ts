/**
 * A file an assistant calls something else than it is, through the upload
 * tools: the tools and the document archive run for real, over a Storage and
 * a database that are stand-ins.
 *
 * The tools held the file against what the assistant called it: a PDF called
 * image/pdf, or a photo called image/jpg, was refused, and so was a file with
 * no extension, by the second tool after its bytes were already sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { MINIMAL_PDF } from '@/tests/fixtures/pdf'
import { receiptImage } from '@/tests/fixtures/receipt-images'

const storage = vi.hoisted(() => {
  const objects = new Map<string, Blob>()
  return {
    objects,
    from: () => ({
      createSignedUploadUrl: async (path: string) => ({ data: { signedUrl: `https://storage.example/${path}` }, error: null }),
      list: async (folder: string, { search = '' }: { search?: string } = {}) => ({
        data: [...objects.keys()]
          .filter((key) => key.startsWith(`${folder}/${search}`))
          .map((key) => ({ id: key, name: key.slice(folder.length + 1), created_at: new Date().toISOString() })),
        error: null,
      }),
      download: async (path: string) =>
        objects.has(path) ? { data: objects.get(path), error: null } : { data: null, error: { message: 'Object not found' } },
      upload: async (path: string, body: ArrayBuffer, options: { contentType: string }) => {
        objects.set(path, new Blob([body], { type: options.contentType }))
        return { data: {}, error: null }
      },
      remove: async (paths: string[]) => {
        paths.forEach((path) => objects.delete(path))
        return { data: [], error: null }
      },
    }),
    getBucket: async () => ({ data: { id: 'documents' }, error: null }),
  }
})

vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: () => ({ storage }),
}))
// No AI entitlement: the file is archived and filed without a reading.
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(false),
}))
vi.mock('@/lib/documents/inbox-extraction/mirror-extraction', () => ({ mirrorExtractionToDocument: vi.fn() }))
vi.mock('@/lib/documents/queued-inbox-item', () => ({ adoptQueuedInboxItem: vi.fn().mockResolvedValue(null) }))

import { tools } from '../server'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

type Row = Record<string, unknown>
interface Sent {
  file_name: string
  mime_type?: string
}

let mock: ReturnType<typeof createTableMockSupabase>
const call = (name: string, args: Row) =>
  tools.find((tool) => tool.name === name)!.execute(args, COMPANY, USER, mock.supabase as never) as Promise<Row>

const WAYS: Record<string, (sent: Sent, bytes: Buffer) => Promise<Row>> = {
  'sent to an upload URL': async (sent, bytes) => {
    const { upload_id, upload_url } = await call('gnubok_create_document_upload', { ...sent })
    storage.objects.set((upload_url as string).replace('https://storage.example/', ''), new Blob([new Uint8Array(bytes)]))
    return call('gnubok_complete_document_upload', { upload_id, ...(sent.mime_type ? { mime_type: sent.mime_type } : {}) })
  },
  'sent in the call': (sent, bytes) => call('gnubok_upload_document', { ...sent, file_content_base64: bytes.toString('base64') }),
}

beforeEach(() => {
  storage.objects.clear()
  mock = createTableMockSupabase({
    document_attachments: (calls) => {
      const row = calls.find((c) => c.method === 'insert')?.args[0] as Row | undefined
      return { data: row ? { id: 'document-1', ...row } : calls.some((c) => c.method === 'limit') ? [] : null }
    },
    invoice_inbox_items: (calls) => {
      const row = calls.find((c) => c.method === 'insert')?.args[0] as Row | undefined
      return { data: row ? { id: row.id, status: row.status } : null }
    },
  })
  Object.assign(mock.supabase, { storage })
})

const JPEG = Buffer.from(receiptImage('jpeg'))
const PDF = Buffer.from(MINIMAL_PDF)
const PAGE = '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'
const DRAWING = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
const ARCHIVE = 'PK\x03\x04\x14\x00 underlag'
const STATEMENT = 'datum;belopp\n2026-10-01;100\n'

describe.each(Object.entries(WAYS))('a file %s', (_way, send) => {
  it.each<[string, Sent, Buffer, string]>([
    ['a photo called kvitto.pdf', { file_name: 'kvitto.pdf' }, JPEG, 'image/jpeg'],
    ['a photo called image/jpg', { file_name: 'kvitto.jpg', mime_type: 'image/jpg' }, JPEG, 'image/jpeg'],
    ['a PDF called image/pdf', { file_name: 'faktura.pdf', mime_type: 'image/pdf' }, PDF, 'application/pdf'],
    ['a PDF called application/octet-stream', { file_name: 'faktura.pdf', mime_type: 'application/octet-stream' }, PDF, 'application/pdf'],
    ['a PDF called text/plain', { file_name: 'faktura.pdf', mime_type: 'text/plain' }, PDF, 'application/pdf'],
    ['a PDF whose type has a parameter', { file_name: 'faktura.pdf', mime_type: 'application/PDF; name="faktura.pdf"' }, PDF, 'application/pdf'],
    ['a PDF with neither a type nor an extension', { file_name: 'Faktura nr. 12' }, PDF, 'application/pdf'],
    ['a photo with neither a type nor an extension', { file_name: 'kvitto' }, JPEG, 'image/jpeg'],
  ])('keeps %s as what it is, in the inbox', async (_what, sent, bytes, type) => {
    await expect(send(sent, bytes)).resolves.toMatchObject({ status: 'received' })

    expect([...storage.objects.values()].map((blob) => blob.type)).toEqual([type])
    expect(mock.payloads('document_attachments', 'insert')).toMatchObject([{ mime_type: type }])
    expect(mock.payloads('invoice_inbox_items', 'insert')).toHaveLength(1)
  })

  it.each<[string, Sent, string]>([
    ['a web page', { file_name: 'faktura.html', mime_type: 'text/html' }, PAGE],
    ['a web page called a PDF', { file_name: 'faktura.pdf' }, PAGE],
    // Its name leaves room for a PDF, and the archive keeps a web page that is called one.
    ['a web page named as a PDF', { file_name: 'faktura.pdf', mime_type: 'text/html' }, PAGE],
    ['a web page with neither a type nor an extension', { file_name: 'faktura' }, PAGE],
    ['a drawing with a script in it', { file_name: 'kvitto.svg', mime_type: 'image/svg+xml' }, DRAWING],
    ['a drawing with a script in it, called a picture', { file_name: 'kvitto.png' }, DRAWING],
    ['a drawing with a script in it, named as a picture and called XML', { file_name: 'kvitto.png', mime_type: 'application/xml' }, DRAWING],
    ['an archive named as a PDF', { file_name: 'underlag.pdf', mime_type: 'application/zip' }, ARCHIVE],
    ['a program with neither a type nor an extension', { file_name: 'faktura' }, 'MZ\x00\x03'],
    ['a bank statement', { file_name: 'kontoutdrag.csv', mime_type: 'text/csv' }, STATEMENT],
    ['a bank statement named as a PDF', { file_name: 'kontoutdrag.pdf', mime_type: 'text/csv' }, STATEMENT],
    ['a bank statement with neither a type nor an extension', { file_name: 'kontoutdrag' }, STATEMENT],
  ])('refuses %s and keeps nothing', async (_what, sent, content) => {
    const error = await send(sent, Buffer.from(content, 'latin1')).then(() => null, (e: unknown) => e)

    expect(error).toMatchObject({ code: expect.stringMatching(/^DOC_UPLOAD_(UNSUPPORTED_TYPE|INVALID_CONTENT)$/) })
    expect([...storage.objects.keys()]).toEqual([])
    expect(mock.payloads('document_attachments', 'insert')).toEqual([])
    expect(mock.payloads('invoice_inbox_items', 'insert')).toEqual([])
  })
})

it('a PDF called a Word file is a PDF, once its bytes are here', async () => {
  await WAYS['sent in the call']({ file_name: 'avtal.docx', mime_type: DOCX }, PDF)

  expect(mock.payloads('document_attachments', 'insert')).toMatchObject([{ mime_type: 'application/pdf' }])
})

it.each<Sent>([
  { file_name: 'avtal.docx' },
  { file_name: 'anteckningar.md' },
  { file_name: 'underlag.zip', mime_type: 'application/octet-stream' },
])('no upload URL for $file_name: neither its type nor its name leaves room for an underlag', async (sent) => {
  await expect(call('gnubok_create_document_upload', { ...sent })).rejects.toMatchObject({ code: 'DOC_UPLOAD_UNSUPPORTED_TYPE' })
})
