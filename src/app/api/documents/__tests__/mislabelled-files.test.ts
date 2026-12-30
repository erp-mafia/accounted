/**
 * A file whose label does not say what it is, sent through every route that
 * archives an uploaded document. The routes, the document service and the
 * reconciliation's underlag run for real; the database and Storage are
 * stand-ins, so what reached Storage is what was kept.
 *
 * The routes held the file against its label: a PDF sent as image/pdf, or
 * with no type at all, was refused, and the reconciliation answered the
 * person who picked the file with a sentence about base64.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRouteParams, createTableMockSupabase } from '@/tests/helpers'
import { receiptImage } from '@/tests/fixtures/receipt-images'

const ids = vi.hoisted(() => ({
  company: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  user: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  document: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  entry: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  period: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
}))
const db = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: async () => ({ user: { id: ids.user }, supabase: db.client, error: null }),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue(ids.company),
  requireCompanyId: vi.fn().mockResolvedValue(ids.company),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
  getCompanyRole: vi.fn().mockResolvedValue({ ok: true, role: 'owner', companyId: ids.company }),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  validateApiKey: vi.fn().mockResolvedValue({
    userId: ids.user, companyId: ids.company, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes: ['documents:write'], mode: 'live',
  }),
  createServiceClientNoCookies: () => db.client,
}))
vi.mock('@supabase/supabase-js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@supabase/supabase-js')>()),
  createClient: () => db.client,
}))
// Which verifikat a file name points at has its own tests: here every file goes to the one it is sent to.
vi.mock('@/lib/documents/underlag-import', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents/underlag-import')>()),
  planPermitsAttach: vi.fn().mockResolvedValue(true),
  underlagHeldElsewhere: vi.fn().mockResolvedValue(null),
  sameBytesOnVoucher: vi.fn().mockResolvedValue({ live: null, struckIds: [] }),
}))

import { getErrorEntry } from '@/lib/errors/structured-errors'
import { POST as upload } from '../route'
import { POST as newVersion } from '../[id]/versions/route'
import { POST as attachUnderlag } from '../../import/documents/attach/route'
import { POST as reconciliationUnderlag } from '../../reconciliation/accounts/[accountKey]/attachments/route'
import { POST as apiUpload } from '../../v1/companies/[companyId]/documents/route'

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const send = (file: File, fields: Record<string, string> = {}, headers: Record<string, string> = {}) => {
  const body = new FormData()
  body.append('file', file)
  for (const [key, value] of Object.entries(fields)) body.append(key, value)
  return new Request('http://localhost/x', { method: 'POST', body, headers })
}

const ROUTES: Record<string, (file: File) => Promise<Response>> = {
  'a new document': (file) => upload(send(file), createMockRouteParams({})),
  'a new version': (file) => newVersion(send(file), createMockRouteParams({ id: ids.document })),
  'an underlag from another system': (file) =>
    attachUnderlag(send(file, { journal_entry_id: ids.entry, fiscal_period_id: ids.period }), createMockRouteParams({})),
  "a reconciliation's underlag": (file) =>
    reconciliationUnderlag(send(file, { through_date: '2026-12-31' }), createMockRouteParams({ accountKey: 'manual:2350' })),
  'the public API': (file) =>
    apiUpload(
      send(file, {}, { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': 'abcd1234-1111-4abc-8def-1234567890ab' }),
      createMockRouteParams({ companyId: ids.company }),
    ),
}

let mock: ReturnType<typeof createTableMockSupabase>
const store = vi.fn()

/** The type of every file that was kept: on the object in Storage, and on its row. */
function kept(): string[][] {
  const rows = mock.calls.flatMap(({ table, method, args }) => {
    const row = args[0] as { mime_type?: string; p_mime_type?: string } | undefined
    if (method === 'insert' && (table === 'document_attachments' || table === 'account_reconciliation_attachments')) return [row?.mime_type]
    return table === 'rpc:create_document_version' && method === 'rpc' ? [row?.p_mime_type] : []
  })
  return store.mock.calls.map(([, , options], i) => [(options as { contentType: string }).contentType, String(rows[i])])
}

const ENTRY = { id: ids.entry, fiscal_period_id: ids.period, status: 'posted', source_voucher_series: 'A', source_voucher_number: 31 }

beforeEach(() => {
  mock = createTableMockSupabase({
    company_members: { data: { company_id: ids.company, role: 'owner' } },
    // One verifikat, or a list of them when it is asked for by a list of ids.
    journal_entries: (calls) => ({ data: calls.some(({ method }) => method === 'in') ? [ENTRY] : ENTRY }),
    document_attachments: (calls) => ({ data: calls.find((c) => c.method === 'insert')?.args[0] ?? { id: ids.document, company_id: ids.company } }),
    account_reconciliation_attachments: (calls) => ({ data: calls.find((c) => c.method === 'insert')?.args[0] ?? null }),
    'rpc:create_document_version': { data: ids.document },
  })
  store.mockReset().mockResolvedValue({ data: {}, error: null })
  Object.assign(mock.supabase, {
    storage: { from: () => ({ upload: store }), getBucket: async () => ({ data: { id: 'documents' }, error: null }) },
  })
  db.client = mock.supabase
})

describe.each(Object.entries(ROUTES))('%s', (_route, post) => {
  const PDF = '%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n'

  it.each<[string, File, string]>([
    ['a photo called kvitto.pdf', new File([receiptImage('jpeg')], 'kvitto.pdf', { type: 'application/pdf' }), 'image/jpeg'],
    ['a photo sent as image/jpg', new File([receiptImage('jpeg')], 'kvitto.jpg', { type: 'image/jpg' }), 'image/jpeg'],
    ['a photo straight from an iPhone, with no type', new File([receiptImage('heic')], 'IMG_0042.HEIC', { type: '' }), 'image/heic'],
    ['a PDF sent as image/pdf', new File([PDF], 'faktura.pdf', { type: 'image/pdf' }), 'application/pdf'],
    ['a PDF sent as application/octet-stream', new File([PDF], 'faktura.pdf', { type: 'application/octet-stream' }), 'application/pdf'],
    ['a PDF sent as text/plain', new File([PDF], 'faktura.pdf', { type: 'text/plain' }), 'application/pdf'],
    ['a PDF called a Word file', new File([PDF], 'avtal.docx', { type: DOCX }), 'application/pdf'],
    ['a PDF with neither a type nor an extension', new File([PDF], 'faktura', { type: '' }), 'application/pdf'],
    ['a CSV that Windows calls an Excel file', new File(['datum;belopp\n2026-10-01;100\n'], 'kontoutdrag.csv', { type: 'application/vnd.ms-excel' }), 'text/csv'],
  ])('keeps %s as what it is', async (_what, file, type) => {
    const res = await post(file)

    expect(res.ok, JSON.stringify(await res.clone().json())).toBe(true)
    expect(kept()).toEqual([[type, type]])
  })

  const PAGE = '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>'
  const DRAWING = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
  const ARCHIVE = 'PK\x03\x04\x14\x00 underlag'

  it.each<[string, File]>([
    ['a web page', new File([PAGE], 'faktura.html', { type: 'text/html' })],
    ['a web page called a PDF', new File([PAGE], 'faktura.pdf', { type: 'application/pdf' })],
    ['a web page that mentions the PDF marker, sent as image/pdf', new File([PAGE.replace('<body>', '<body>%PDF-1.4')], 'faktura.pdf', { type: 'image/pdf' })],
    ['a web page with neither a type nor an extension', new File([PAGE], 'faktura', { type: '' })],
    ['a drawing with a script in it', new File([DRAWING], 'kvitto.svg', { type: 'image/svg+xml' })],
    ['a drawing with a script in it, called a picture', new File([DRAWING], 'kvitto.png', { type: 'image/png' })],
    ['a program', new File(['MZ\x00\x03'], 'faktura.exe', { type: 'application/x-msdownload' })],
    ['a program called a picture', new File(['MZ\x00\x03'], 'kvitto.jpg', { type: 'image/jpeg' })],
    ['a script with neither a type nor an extension', new File(['#!/bin/sh\n# %PDF-1.4\n'], 'faktura', { type: '' })],
    ['an archive', new File([ARCHIVE], 'underlag.zip', { type: 'application/zip' })],
    ['an archive called a Word file', new File([ARCHIVE], 'avtal.docx', { type: DOCX })],
  ])('refuses %s, in words for the person who sent it', async (_what, file) => {
    const res = await post(file)

    expect(res.status).toBe(400)
    expect(store).not.toHaveBeenCalled()
    const { error } = (await res.json()) as { error: string | { message: string } }
    // The document service's own sentence names types and base64: it is for the log.
    expect(typeof error === 'string' ? error : error.message).not.toMatch(/base64|förväntade|binärfil|^Filinnehållet/)
  })
})

it("answers a reconciliation's unreadable file in the reader's language", async () => {
  const res = await ROUTES["a reconciliation's underlag"](new File(['not a PDF'], 'kontoutdrag.pdf', { type: 'application/pdf' }))

  expect(res.status).toBe(400)
  const { error } = (await res.json()) as { error: { code: string; message: string; message_en: string } }
  const entry = getErrorEntry('DOC_UPLOAD_INVALID_CONTENT')!
  expect(error).toMatchObject({ code: 'DOC_UPLOAD_INVALID_CONTENT', message: entry.message_sv, message_en: entry.message_en })
})
