/**
 * Files emailed with an invoice through the v1 door of the operation
 * registry (src/lib/operations/invoice-attachments.ts via lib/operations/v1.ts):
 *   GET    /api/v1/companies/:companyId/invoices/:id/attachments
 *   POST   /api/v1/companies/:companyId/invoices/:id/attachments
 *   DELETE /api/v1/companies/:companyId/invoices/:id/attachments/:documentId
 *
 * The rules (lib/invoices/invoice-attachments.ts) are shared with the invoice
 * page; here: auth and scope (a draft-only key attaches, it never needs the
 * send scope), validation, 404s, the refusal on an invoice past draft, and a
 * dry run writing nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET, POST } from '../route'
import { DELETE } from '../[documentId]/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

type TableResp = { data?: unknown; error?: unknown }

/** Per-table queue mock (the last entry repeats) that records every (table, method, args). */
function makeClient(byTable: Record<string, TableResp | TableResp[]>) {
  const mock = createTableMockSupabase()
  for (const [table, value] of Object.entries(byTable)) mock.setTable(table, value)
  return { calls: mock.calls, from: mock.supabase.from, rpc: mock.supabase.rpc }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INVOICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DOC_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const DRAFT = { data: { id: INVOICE_ID, status: 'draft' }, error: null }
const SENT = { data: { id: INVOICE_ID, status: 'sent' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/invoices/${INVOICE_ID}/attachments`
const DOC_ROW = {
  id: DOC_A,
  file_name: 'tidrapport.pdf',
  mime_type: 'application/pdf',
  file_size_bytes: 48210,
  created_at: '2026-11-01T09:00:00.000Z',
  is_current_version: true,
}
const LINK = {
  document_id: DOC_A,
  created_at: '2026-11-06T10:00:00.000Z',
  document: { file_name: 'tidrapport.pdf', mime_type: 'application/pdf', file_size_bytes: 48210, storage_path: 'x/y.pdf' },
}
const ATTACHMENT = {
  document_id: DOC_A,
  file_name: 'tidrapport.pdf',
  mime_type: 'application/pdf',
  file_size_bytes: 48210,
  created_at: '2026-11-06T10:00:00.000Z',
}

/** A key that creates and edits drafts and reads invoices, without the send scope. */
const DRAFT_KEY = {
  userId: 'user-1',
  companyId: COMPANY_ID,
  apiKeyId: 'ak_1',
  apiKeyName: 'Kundportal',
  scopes: ['invoices:read', 'invoices:draft'],
  mode: 'live',
}

function request(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  })
}

const attach = (url = BASE) =>
  POST(request(url, { method: 'POST', body: JSON.stringify({ document_ids: [DOC_A] }) }), invoiceParams)
const invoiceParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: INVOICE_ID }) }
const documentParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: INVOICE_ID, documentId: DOC_A }) }
const detach = (url = `${BASE}/${DOC_A}`) => DELETE(request(url, { method: 'DELETE' }), documentParams)

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
const writesTo = (client: ReturnType<typeof makeClient>, table: string) =>
  client.calls.filter((c) => c.table === table && WRITES.has(c.method))

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(DRAFT_KEY)
})

describe('GET /invoices/:id/attachments', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await GET(request(BASE), invoiceParams)).status).toBe(401)
  })

  it('403 without invoices:read', async () => {
    mockValidate.mockResolvedValue({ ...DRAFT_KEY, scopes: ['invoices:draft'] })
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await GET(request(BASE), invoiceParams)).status).toBe(403)
  })

  it('404 INVOICE_NOT_FOUND for an invoice outside the company', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER, invoices: { data: null, error: null } }))
    const res = await GET(request(BASE), invoiceParams)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('INVOICE_NOT_FOUND')
  })

  it('200 with the files in the order they are emailed', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: MEMBER, invoices: SENT, invoice_attachments: { data: [LINK], error: null } }),
    )
    const res = await GET(request(BASE), invoiceParams)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ invoice_id: INVOICE_ID, attachments: [ATTACHMENT] })
  })
})

describe('POST /invoices/:id/attachments', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await attach()).status).toBe(401)
  })

  it('403 for a read-only key', async () => {
    mockValidate.mockResolvedValue({ ...DRAFT_KEY, scopes: ['invoices:read'] })
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await attach()).status).toBe(403)
  })

  it('400 VALIDATION_ERROR for no documents, a malformed id and more than 10', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    const eleven = JSON.stringify({ document_ids: Array.from({ length: 11 }, () => crypto.randomUUID()) })
    for (const body of ['{"document_ids":[]}', '{"document_ids":["nope"]}', '{}', eleven]) {
      const res = await POST(request(BASE, { method: 'POST', body }), invoiceParams)
      expect(res.status, body).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    }
  })

  it('404 INVOICE_NOT_FOUND for an invoice outside the company', async () => {
    const client = makeClient({ company_members: MEMBER, invoices: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await attach()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('INVOICE_NOT_FOUND')
    expect(writesTo(client, 'invoice_attachments')).toEqual([])
  })

  it('409 INVOICE_ATTACHMENTS_FIXED on an invoice past draft, writing nothing', async () => {
    const client = makeClient({ company_members: MEMBER, invoices: SENT })
    mockServiceClient.mockReturnValue(client)
    const res = await attach()
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('INVOICE_ATTACHMENTS_FIXED')
    expect(writesTo(client, 'invoice_attachments')).toEqual([])
  })

  it('404 for a document the company does not have, writing nothing', async () => {
    const client = makeClient({
      company_members: MEMBER,
      invoices: DRAFT,
      invoice_attachments: { data: [], error: null },
      document_attachments: { data: [], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await attach()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('INVOICE_ATTACHMENT_DOCUMENT_NOT_FOUND')
    expect(writesTo(client, 'invoice_attachments')).toEqual([])
  })

  it('a dry run answers the set the draft would carry and writes nothing', async () => {
    const client = makeClient({
      company_members: MEMBER,
      invoices: DRAFT,
      invoice_attachments: { data: [], error: null },
      document_attachments: { data: [DOC_ROW], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await attach(`${BASE}?dry_run=true`)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({
      dry_run: true,
      preview: { invoice_id: INVOICE_ID, attachment_count_after: 1, attachments: [{ document_id: DOC_A, file_name: 'tidrapport.pdf' }] },
    })
    expect(writesTo(client, 'invoice_attachments')).toEqual([])
  })

  it('a draft-only key attaches the file to the draft and sends nothing', async () => {
    const client = makeClient({
      company_members: MEMBER,
      invoices: DRAFT,
      invoice_attachments: [{ data: [], error: null }, { data: null, error: null }, { data: [LINK], error: null }],
      document_attachments: { data: [DOC_ROW], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await attach()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ invoice_id: INVOICE_ID, attachments: [ATTACHMENT] })
    expect(writesTo(client, 'invoice_attachments')).toEqual([
      { table: 'invoice_attachments', method: 'insert', args: [{ company_id: COMPANY_ID, invoice_id: INVOICE_ID, document_id: DOC_A }] },
    ])
    // Nothing about the invoice itself changes: it stays a draft.
    expect(writesTo(client, 'invoices')).toEqual([])
    expect(client.calls.some((c) => c.table === 'invoice_deliveries')).toBe(false)
  })

  it('a key with invoices:write attaches too (it includes invoices:draft)', async () => {
    mockValidate.mockResolvedValue({ ...DRAFT_KEY, scopes: ['invoices:write'] })
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: MEMBER,
        invoices: DRAFT,
        invoice_attachments: [{ data: [], error: null }, { data: null, error: null }, { data: [LINK], error: null }],
        document_attachments: { data: [DOC_ROW], error: null },
      }),
    )
    expect((await attach()).status).toBe(200)
  })
})

describe('DELETE /invoices/:id/attachments/:documentId', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await detach()).status).toBe(401)
  })

  it('400 VALIDATION_ERROR for a malformed document id', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    const res = await DELETE(request(`${BASE}/nope`, { method: 'DELETE' }), {
      params: Promise.resolve({ companyId: COMPANY_ID, id: INVOICE_ID, documentId: 'nope' }),
    })
    expect(res.status).toBe(400)
  })

  it('409 INVOICE_ATTACHMENTS_FIXED on an invoice past draft, removing nothing', async () => {
    const client = makeClient({ company_members: MEMBER, invoices: SENT })
    mockServiceClient.mockReturnValue(client)
    const res = await detach()
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('INVOICE_ATTACHMENTS_FIXED')
    expect(writesTo(client, 'invoice_attachments')).toEqual([])
  })

  it('404 INVOICE_ATTACHMENT_NOT_FOUND for a file the draft does not carry', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: MEMBER, invoices: DRAFT, invoice_attachments: { data: [], error: null } }),
    )
    const res = await detach()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('INVOICE_ATTACHMENT_NOT_FOUND')
  })

  it('a dry run checks the file is attached and removes nothing', async () => {
    const client = makeClient({ company_members: MEMBER, invoices: DRAFT, invoice_attachments: { data: [LINK], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await detach(`${BASE}/${DOC_A}?dry_run=true`)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ dry_run: true, preview: { document_id: DOC_A, remove: true } })
    expect(writesTo(client, 'invoice_attachments')).toEqual([])
  })

  it('removes only the attachment, never the document', async () => {
    const client = makeClient({
      company_members: MEMBER,
      invoices: DRAFT,
      invoice_attachments: { data: [{ id: 'link-1' }], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await detach()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ invoice_id: INVOICE_ID, document_id: DOC_A, removed: true })
    expect(writesTo(client, 'invoice_attachments').map((c) => c.method)).toEqual(['delete'])
    expect(writesTo(client, 'document_attachments')).toEqual([])
  })
})
