/**
 * Document reads and delete through the v1 door of the operation registry
 * (src/lib/operations/documents.ts via lib/operations/v1.ts):
 *   GET    /api/v1/companies/:companyId/documents
 *   GET    /api/v1/companies/:companyId/documents/:id
 *   DELETE /api/v1/companies/:companyId/documents/:id
 *
 * The rule under test is the service's (lib/documents/document-actions.ts):
 * a document linked to a verifikat is räkenskapsinformation (BFL 7 kap 2 §)
 * and is never deleted, and a dry run writes nothing. The list and the read
 * name each document's type as Dokument reads it (lib/documents/locked-period.ts),
 * and the list filters by it.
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
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET as listDocuments } from '../route'
import { GET as getDocument, DELETE as deleteDocument } from '../[id]/route'
import { isIdempotencyClaim } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface TableResp {
  data?: unknown
  error?: unknown
}

/** Per-table queue mock that also records every (table, method, args). */
function makeClient(byTable: Record<string, TableResp | TableResp[]>) {
  const queues = new Map<string, TableResp[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const buildChain = (key: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              const q = queues.get(key)
              resolve(q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null }))
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            return buildChain(key)
          }
        },
      },
    )
  const rpc = vi.fn((...args: unknown[]) => {
    calls.push({ table: 'rpc', method: 'rpc', args })
    return buildChain('rpc')
  })
  const storage = { from: vi.fn(() => buildChain('storage')) }
  return { calls, from: vi.fn((table: string) => buildChain(table)), rpc, storage }
}

const WRITES = new Set(['insert', 'update', 'upsert', 'delete', 'remove'])
/** Business tables only: withApiV1's own bookkeeping (idempotency, usage) is not the operation's. */
const BOOKS = new Set(['document_attachments', 'storage', 'transactions', 'invoice_inbox_items'])
const wrote = (client: ReturnType<typeof makeClient>) =>
  client.calls.some((c) => (BOOKS.has(c.table) && WRITES.has(c.method)) || (c.method === 'rpc' && !isIdempotencyClaim(c)))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DOC_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const JE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const TX_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/documents`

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

const companyParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }
const docParams = (id = DOC_ID) => ({ params: Promise.resolve({ companyId: COMPANY_ID, id }) })

function docRow(overrides: Record<string, unknown> = {}) {
  return {
    id: DOC_ID,
    file_name: 'kvitto.pdf',
    mime_type: 'application/pdf',
    file_size_bytes: 1234,
    sha256_hash: 'abc',
    version: 1,
    is_current_version: true,
    upload_source: 'email',
    journal_entry_id: null,
    journal_entry_line_id: null,
    created_at: '2026-09-02T07:41:10.000Z',
    storage_path: 'documents/u/kvitto.pdf',
    user_id: 'user-1',
    original_id: null,
    superseded_by_id: null,
    digitization_date: null,
    doc_type: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['documents:read', 'documents:write'],
    mode: 'live',
  })
})

describe('GET /api/v1/companies/:companyId/documents', () => {
  const get = (query = '') => listDocuments(request(`${BASE}${query}`, { method: 'GET' }), companyParams)

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await get()).status).toBe(401)
  })

  it('403 without documents:read', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['transactions:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await get()).status).toBe(403)
  })

  it('400 on a malformed date filter', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    const res = await get('?uploaded_from=2026-9-1')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('pages newest first with a cursor, filters unlinked, and returns metadata only', async () => {
    const rows = [docRow(), docRow({ id: '11111111-1111-4111-8111-111111111111', created_at: '2026-09-01T07:00:00.000Z' })]
    const client = makeClient({ company_members: MEMBER, document_attachments: { data: rows, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await get('?linked=false&limit=1&uploaded_from=2026-09-01&uploaded_to=2026-09-30')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.documents).toHaveLength(1)
    expect(body.data.documents[0]).toMatchObject({ document_id: DOC_ID, linked: false, file_name: 'kvitto.pdf' })
    expect(body.data.documents[0].storage_path).toBeUndefined()
    expect(body.data.next_cursor).toEqual(expect.any(String))
    const docCalls = client.calls.filter((c) => c.table === 'document_attachments')
    expect(docCalls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['company_id', COMPANY_ID] }))
    expect(docCalls).toContainEqual(expect.objectContaining({ method: 'is', args: ['journal_entry_id', null] }))
    expect(docCalls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['is_current_version', true] }))
    expect(docCalls).toContainEqual(expect.objectContaining({ method: 'lt', args: ['created_at', '2026-10-01T00:00:00Z'] }))
  })

  // The receipt of an expense an employee sent in is decided under Utlägg while its report is open
  // (lib/documents/expense-report-hold.ts): it is not among the documents waiting for a verifikat.
  it('leaves the receipt an open employee expense report holds out of linked=false, and only there', async () => {
    const HELD = '22222222-2222-4222-8222-222222222222'
    const tables = {
      company_members: MEMBER,
      document_attachments: { data: [docRow()], error: null },
      employee_expense_reports: { data: [{ document_id: HELD }], error: null },
    }
    const unlinked = makeClient(tables)
    mockServiceClient.mockReturnValue(unlinked)
    expect((await get('?linked=false')).status).toBe(200)
    expect(unlinked.calls.filter((c) => c.table === 'employee_expense_reports')).toContainEqual(
      expect.objectContaining({ method: 'in', args: ['status', ['pending', 'approving']] }),
    )
    expect(unlinked.calls.filter((c) => c.table === 'document_attachments')).toContainEqual(
      expect.objectContaining({ method: 'not', args: ['id', 'in', `(${HELD})`] }),
    )

    const everything = makeClient(tables)
    mockServiceClient.mockReturnValue(everything)
    expect((await get('')).status).toBe(200)
    expect(everything.calls.some((c) => c.table === 'employee_expense_reports')).toBe(false)
  })

  it('answers a server failure when what the expense reports hold cannot be read, never a list that may offer the receipt', async () => {
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: { data: [docRow()], error: null },
      employee_expense_reports: { data: null, error: { code: '57014', message: 'statement timeout' } },
    })
    mockServiceClient.mockReturnValue(client)
    expect((await get('?linked=false')).status).toBeGreaterThanOrEqual(500)
  })

  it('400 on a fiscal_period_id that is not a UUID, asking the database nothing', async () => {
    const client = makeClient({ company_members: MEMBER })
    mockServiceClient.mockReturnValue(client)
    const res = await get('?fiscal_period_id=2026')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(client.calls.some((c) => c.table === 'document_attachments')).toBe(false)
  })

  it('fiscal_period_id lists the underlag of the verifikat in that period, joined through journal_entry_id', async () => {
    const PERIOD_ID = '33333333-3333-4333-8333-333333333333'
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: { data: [docRow({ journal_entry_id: JE_ID, journal_entries: { fiscal_period_id: PERIOD_ID } })], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await get(`?fiscal_period_id=${PERIOD_ID}`)
    expect(res.status).toBe(200)
    const [doc] = (await res.json()).data.documents
    expect(doc).toMatchObject({ document_id: DOC_ID, linked: true, journal_entry_id: JE_ID })
    // The join only filters: it is not part of the answer.
    expect(doc.journal_entries).toBeUndefined()
    const docCalls = client.calls.filter((c) => c.table === 'document_attachments')
    expect(String(docCalls.find((c) => c.method === 'select')?.args[0])).toContain(
      'journal_entries!document_attachments_journal_entry_id_fkey!inner(fiscal_period_id)',
    )
    expect(docCalls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['journal_entries.fiscal_period_id', PERIOD_ID] }))
    expect(docCalls).toContainEqual(expect.objectContaining({ method: 'neq', args: ['journal_entries.status', 'cancelled'] }))
    expect(docCalls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['company_id', COMPANY_ID] }))
  })

  it('joins no verifikat when fiscal_period_id is not asked for', async () => {
    const client = makeClient({ company_members: MEMBER, document_attachments: { data: [docRow()], error: null } })
    mockServiceClient.mockReturnValue(client)
    expect((await get('?linked=true')).status).toBe(200)
    const docCalls = client.calls.filter((c) => c.table === 'document_attachments')
    expect(String(docCalls.find((c) => c.method === 'select')?.args[0])).not.toContain('journal_entries')
  })

  it('lists as before while the expense reports table is not in the database yet', async () => {
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: { data: [docRow()], error: null },
      employee_expense_reports: { data: null, error: { code: 'PGRST205', message: 'not in the schema cache' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await get('?linked=false')
    expect(res.status).toBe(200)
    expect((await res.json()).data.documents).toHaveLength(1)
  })
})

describe('GET /api/v1/companies/:companyId/documents: doc_type', () => {
  const get = (query = '') => listDocuments(request(`${BASE}${query}`, { method: 'GET' }), companyParams)
  const BOOKED_ID = '11111111-1111-4111-8111-111111111111'
  const CORRECTED_ID = '33333333-3333-4333-8333-333333333333'
  const docCalls = (client: ReturnType<typeof makeClient>) => client.calls.filter((c) => c.table === 'document_attachments')

  it('names each document\'s type, and a booked one typed after its period closed by its classification', async () => {
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: {
        data: [
          docRow({ doc_type: 'receipt' }),
          docRow({ id: BOOKED_ID, doc_type: null, journal_entry_id: JE_ID }),
          docRow({ id: TX_ID }),
          docRow({ id: CORRECTED_ID, doc_type: 'supplier_invoice', journal_entry_id: JE_ID }),
        ],
        error: null,
      },
      document_classifications: { data: [{ document_id: BOOKED_ID, doc_type: 'supplier_invoice' }, { document_id: CORRECTED_ID, doc_type: 'customer_invoice' }], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.documents.map((d: { doc_type: string | null }) => d.doc_type)).toEqual(['receipt', 'supplier_invoice', null, 'customer_invoice'])
    // Only the booked documents are looked up.
    expect(client.calls).toContainEqual({ table: 'document_classifications', method: 'in', args: ['document_id', [BOOKED_ID, CORRECTED_ID]] })
    // Without a filter the list joins nothing.
    expect(String(docCalls(client).find((c) => c.method === 'select')?.args[0])).not.toContain('type_match')
  })

  it('filters by the type Dokument shows: a booked document\'s current classification, else the row\'s', async () => {
    const client = makeClient({ company_members: MEMBER, document_attachments: { data: [docRow({ doc_type: 'minutes.board' })], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await get('?doc_type=minutes.board')
    expect(res.status).toBe(200)
    expect((await res.json()).data.documents[0].doc_type).toBe('minutes.board')
    const calls = docCalls(client)
    expect(String(calls.find((c) => c.method === 'select')?.args[0])).toContain('type_match:document_classifications()')
    expect(calls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['type_match.is_current', true] }))
    expect(calls).toContainEqual(expect.objectContaining({ method: 'in', args: ['type_match.doc_type', ['minutes.board']] }))
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'or',
        args: [
          'and(type_match.not.is.null,or(journal_entry_id.not.is.null,journal_entry_line_id.not.is.null)),and(doc_type.in.(minutes.board),or(type_current.is.null,and(journal_entry_id.is.null,journal_entry_line_id.is.null)))',
        ],
      }),
    )
    // The company fence stays.
    expect(calls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['company_id', COMPANY_ID] }))
  })

  it('a folder lists every type on its shelf, as gnubok_list_records does', async () => {
    const client = makeClient({ company_members: MEMBER, document_attachments: { data: [], error: null } })
    mockServiceClient.mockReturnValue(client)
    expect((await get('?doc_type=supplier_invoices')).status).toBe(200)
    expect(docCalls(client)).toContainEqual(
      expect.objectContaining({ method: 'in', args: ['type_match.doc_type', ['supplier_invoice', 'credit_note']] }),
    )
  })

  it('untyped: no type on the row and no classification that types a booked document', async () => {
    const client = makeClient({ company_members: MEMBER, document_attachments: { data: [docRow()], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await get('?doc_type=untyped&linked=false')
    expect(res.status).toBe(200)
    const calls = docCalls(client)
    expect(calls).toContainEqual(expect.objectContaining({ method: 'is', args: ['doc_type', null] }))
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'or', args: ['type_current.is.null,and(journal_entry_id.is.null,journal_entry_line_id.is.null)'] }),
    )
    expect(calls).toContainEqual(expect.objectContaining({ method: 'is', args: ['journal_entry_id', null] }))
  })

  it('answers an error, not a page that contradicts its own filter, when the type cannot be read', async () => {
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: { data: [docRow({ id: BOOKED_ID, journal_entry_id: JE_ID })], error: null },
      document_classifications: { data: null, error: { message: 'canceling statement due to statement timeout' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await get('?doc_type=receipt')
    // A statement timeout is the retryable 503; no page is answered.
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body.data).toBeUndefined()
    expect(body.error.code).toEqual(expect.any(String))
  })

  it.each(['invoice', 'booked', 'receipt,other'])('400 on doc_type=%s, which is neither a type, a folder nor untyped', async (value) => {
    const client = makeClient({ company_members: MEMBER })
    mockServiceClient.mockReturnValue(client)
    const res = await get(`?doc_type=${encodeURIComponent(value)}`)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(docCalls(client)).toEqual([])
  })
})

describe('GET /api/v1/companies/:companyId/documents/:id', () => {
  const get = (id = DOC_ID) => getDocument(request(`${BASE}/${id}`, { method: 'GET' }), docParams(id))

  it('400 on a non-UUID id', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await get('nope')).status).toBe(400)
  })

  it('404 DOC_NOT_FOUND for a document outside the company', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER, document_attachments: { data: null, error: null } }))
    const res = await get()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('DOC_NOT_FOUND')
  })

  it('answers metadata with the transactions and inbox item that hold it', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: MEMBER,
        document_attachments: { data: docRow({ journal_entry_id: JE_ID }), error: null },
        transactions: { data: [{ id: TX_ID }], error: null },
        invoice_inbox_items: { data: [{ id: '22222222-2222-4222-8222-222222222222' }], error: null },
      }),
    )
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({
      document_id: DOC_ID,
      linked: true,
      journal_entry_id: JE_ID,
      transaction_ids: [TX_ID],
      inbox_item_id: '22222222-2222-4222-8222-222222222222',
      doc_type: null,
    })
    // Metadata only without include: no part is read or answered.
    for (const part of ['text', 'reading', 'links', 'arrivals', 'notice']) expect(body.data).not.toHaveProperty(part)
  })

  it('adds the parts named in include: page text, paged and capped, and the records that hold it', async () => {
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: { data: docRow({ journal_entry_id: JE_ID, page_count: 2, pages_read_at: '2026-09-02T07:42:00Z' }), error: null },
      document_pages: { data: [{ page_no: 1, text: 'Kvitto 349,50 kr', reader: 'pdf_text', has_text_layer: true }], error: null },
      journal_entries: { data: { id: JE_ID, voucher_series: 'A', voucher_number: 12, entry_date: '2026-09-02', status: 'posted', description: 'Kontorsmaterial' }, error: null },
      transactions: { data: [{ id: TX_ID }], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await getDocument(request(`${BASE}/${DOC_ID}?include=text,links&max_chars=1000`, { method: 'GET' }), docParams())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.text).toMatchObject({ status: 'read', max_chars: 1000, pages_needing_vision: [2], next_page: null })
    expect(body.data.text.pages[0].text).toContain('Kvitto 349,50 kr')
    expect(body.data.text.hint).toContain('GET /documents/{id}/download')
    expect(body.data.links.journal_entry).toMatchObject({ journal_entry_id: JE_ID, voucher: 'A12', status: 'posted' })
    expect(body.data.links.transactions.map((t: { transaction_id: string }) => t.transaction_id)).toEqual([TX_ID])
    expect(body.data.notice).toBeDefined()
    expect(body.data.reading).toBeUndefined()
    // The page read is the company's own.
    expect(client.calls).toContainEqual({ table: 'document_pages', method: 'eq', args: ['company_id', COMPANY_ID] })
  })

  it('names the type a booked document keeps on its classification, in the metadata and the reading alike', async () => {
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: { data: docRow({ journal_entry_id: JE_ID, admission_state: 'admitted' }), error: null },
      document_classifications: [
        { data: [{ document_id: DOC_ID, doc_type: 'receipt' }], error: null },
        {
          data: { doc_type: 'receipt', confidence: 1, relevance: 'relevant', decided_by: 'human', model: null, language: 'sv', is_multi_document: false, summary: null, created_at: '2026-09-03T08:00:00Z' },
          error: null,
        },
      ],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await getDocument(request(`${BASE}/${DOC_ID}?include=reading`, { method: 'GET' }), docParams())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.doc_type).toBe('receipt')
    expect(body.data.reading.doc_type).toBe('receipt')
  })

  it('400 on an unknown include part or a max_chars out of range', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    const unknown = await getDocument(request(`${BASE}/${DOC_ID}?include=text,bytes`, { method: 'GET' }), docParams())
    expect(unknown.status).toBe(400)
    expect((await unknown.json()).error.code).toBe('VALIDATION_ERROR')
    const tiny = await getDocument(request(`${BASE}/${DOC_ID}?include=text&max_chars=10`, { method: 'GET' }), docParams())
    expect(tiny.status).toBe(400)
  })
})

describe('DELETE /api/v1/companies/:companyId/documents/:id', () => {
  const del = (query = '', id = DOC_ID) =>
    deleteDocument(request(`${BASE}/${id}${query}`, { method: 'DELETE' }), docParams(id))

  it('403 without documents:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['documents:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await del()).status).toBe(403)
  })

  it('400 on a non-UUID id', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: MEMBER }))
    expect((await del('', 'nope')).status).toBe(400)
  })

  it('404 DOC_NOT_FOUND for a document outside the company', async () => {
    const client = makeClient({ company_members: MEMBER, document_attachments: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('DOC_NOT_FOUND')
    expect(wrote(client)).toBe(false)
  })

  it('409 DOC_DELETE_LINKED for a document linked to a verifikat (BFL 7 kap 2 §), writing nothing', async () => {
    const client = makeClient({ company_members: MEMBER, document_attachments: { data: docRow({ journal_entry_id: JE_ID }), error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('DOC_DELETE_LINKED')
    expect(wrote(client)).toBe(false)
  })

  it('the dry run applies the same rule and writes nothing', async () => {
    const linked = makeClient({ company_members: MEMBER, document_attachments: { data: docRow({ journal_entry_id: JE_ID }), error: null } })
    mockServiceClient.mockReturnValue(linked)
    expect((await del('?dry_run=true')).status).toBe(409)

    const free = makeClient({ company_members: MEMBER, document_attachments: { data: docRow(), error: null } })
    mockServiceClient.mockReturnValue(free)
    const res = await del('?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toEqual({ document_id: DOC_ID, file_name: 'kvitto.pdf', would_delete: true, inbox_item_ids_deleted_too: [] })
    expect(wrote(free)).toBe(false)
  })

  // crm#230: the v1 door (and the MCP tool behind the same operation) refuses
  // every record that holds a document, on the commit path and in the dry run.
  it.each<{ pin: string; tables: Record<string, TableResp>; code: string }>([
    { pin: 'supplier invoice underlag', tables: { supplier_invoices: { data: [{ id: 'si-1' }], error: null } }, code: 'DOC_DELETE_SUPPLIER_INVOICE_UNDERLAG' },
    { pin: 'utlägg underlag', tables: { expense_claims: { data: [{ id: 'ec-1' }], error: null } }, code: 'DOC_DELETE_EXPENSE_CLAIM_UNDERLAG' },
    {
      pin: 'the receipt of an open employee expense report',
      tables: { employee_expense_reports: { data: [{ document_id: DOC_ID }], error: null } },
      code: 'DOC_DELETE_EXPENSE_REPORT_RECEIPT',
    },
    {
      pin: 'a booked inbox item',
      tables: { invoice_inbox_items: { data: [{ created_journal_entry_id: JE_ID, created_supplier_invoice_id: null }], error: null } },
      code: 'DOC_DELETE_BOOKED_INBOX_ITEM',
    },
    { pin: 'a bank transaction', tables: { transactions: { data: [{ id: TX_ID }], error: null } }, code: 'DOCUMENT_DELETE_BLOCKED_BY_TRANSACTION' },
  ])('409 $code for $pin, commit and dry run alike, writing nothing', async ({ tables, code }) => {
    for (const query of ['', '?dry_run=true']) {
      const client = makeClient({ company_members: MEMBER, document_attachments: { data: docRow(), error: null }, ...tables })
      mockServiceClient.mockReturnValue(client)
      const res = await del(query)
      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe(code)
      expect(wrote(client)).toBe(false)
    }
  })

  // crm#1565: the MCP tool behind this operation deleted the document and
  // left its inbox item waiting in Behöver dig with no underlag.
  it('takes the unbooked inbox item the document alone stood for, and the dry run names it', async () => {
    const INBOX_ID = '11111111-1111-4111-8111-111111111111'
    const item = { id: INBOX_ID, document_id: DOC_ID, peppol_xml_document_id: null, matched_transaction_id: null, created_journal_entry_id: null, created_supplier_invoice_id: null }
    const inboxReads = [{ data: [item], error: null }, { data: [], error: null }]

    const preview = makeClient({ company_members: MEMBER, document_attachments: { data: docRow(), error: null }, invoice_inbox_items: inboxReads })
    mockServiceClient.mockReturnValue(preview)
    const dry = await del('?dry_run=true')
    expect(dry.status).toBe(200)
    expect((await dry.json()).data.preview.inbox_item_ids_deleted_too).toEqual([INBOX_ID])
    expect(wrote(preview)).toBe(false)

    const client = makeClient({
      company_members: MEMBER,
      document_attachments: [{ data: docRow(), error: null }, { data: null, error: null }],
      invoice_inbox_items: [...inboxReads, { data: null, error: null }],
      storage: { data: [], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ document_id: DOC_ID, deleted: true })
    const writes = client.calls.filter((c) => WRITES.has(c.method) && (c.table === 'document_attachments' || c.table === 'invoice_inbox_items'))
    expect(writes.map((c) => c.table)).toEqual(['document_attachments', 'invoice_inbox_items'])
    expect(client.calls).toContainEqual({ table: 'invoice_inbox_items', method: 'in', args: ['id', [INBOX_ID]] })
  })

  it('deletes an unlinked document and its stored file', async () => {
    const client = makeClient({
      company_members: MEMBER,
      document_attachments: [{ data: docRow(), error: null }, { data: null, error: null }],
      storage: { data: [], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ document_id: DOC_ID, deleted: true })
    expect(client.calls).toContainEqual(expect.objectContaining({ table: 'document_attachments', method: 'delete' }))
    expect(client.calls).toContainEqual(expect.objectContaining({ table: 'storage', method: 'remove' }))
  })
})
