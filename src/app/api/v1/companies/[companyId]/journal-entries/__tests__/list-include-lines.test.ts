/**
 * GET /journal-entries?include=lines: the list carries each entry's lines,
 * the rows GET /{id} returns, so a full year reads page by page instead of
 * one detail call per verifikat. Without include the list stays the header
 * only and joins nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

beforeAll(() => {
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
import { listEndpoints } from '@/lib/api/v1/registry'
import { PAGE_SIZE } from '@/lib/supabase/fetch-all'
import { GET as listEntries } from '../route'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ENTRY_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const ENTRY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const MEMBER = { data: { company_id: COMPANY_ID, user_id: 'user-1', role: 'owner' }, error: null }

function line(n: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`,
    account_number: '1930',
    debit_amount: 0,
    credit_amount: 100,
    line_description: null,
    currency: 'SEK',
    amount_in_currency: null,
    exchange_rate: null,
    tax_code: null,
    dimensions: {},
    cost_center: null,
    project: null,
    sort_order: n,
    ...overrides,
  }
}

function entry(id: string, createdAt: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    fiscal_period_id: PERIOD_ID,
    voucher_series: 'A',
    voucher_number: 1,
    entry_date: '2026-05-12',
    description: 'Konsultarvode maj',
    status: 'posted',
    source_type: 'manual',
    source_id: null,
    notes: null,
    reverses_id: null,
    reversed_by_id: null,
    correction_of_id: null,
    created_at: createdAt,
    updated_at: createdAt,
    ...extra,
  }
}

type Mock = ReturnType<typeof createTableMockSupabase>

/** The per-table mock, served as the API key's client. */
function makeClient(tables: Parameters<typeof createTableMockSupabase>[0]): Mock {
  const mock = createTableMockSupabase(tables)
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

const URL_BASE = `http://localhost/api/v1/companies/${COMPANY_ID}/journal-entries`
const companyParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }
function get(query = '', { auth = true } = {}): Promise<Response> {
  const headers: Record<string, string> = {}
  if (auth) headers.Authorization = 'Bearer test-fixture-not-a-real-key'
  return listEntries(new Request(`${URL_BASE}${query}`, { headers }), companyParams)
}

const entrySelect = (client: Mock) =>
  String(client.calls.find((c) => c.table === 'journal_entries' && c.method === 'select')?.args[0])

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    scopes: ['reports:read'],
    mode: 'live',
  })
})

describe('GET /journal-entries?include=lines', () => {
  it('401 without an API key', async () => {
    makeClient({ company_members: MEMBER })
    expect((await get('?include=lines', { auth: false })).status).toBe(401)
  })

  it.each(['receipts', 'lines,links', 'LINES'])('400 VALIDATION_ERROR on include=%s, asking the database nothing', async (value) => {
    const client = makeClient({ company_members: MEMBER })
    const res = await get(`?include=${encodeURIComponent(value)}`)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(client.calls.some((c) => c.table === 'journal_entries')).toBe(false)
  })

  it('without include the list is the header only: no join, no lines key', async () => {
    const client = makeClient({
      company_members: MEMBER,
      journal_entries: { data: [entry(ENTRY_A, '2026-05-13T10:00:00Z')], error: null },
    })
    const res = await get(`?fiscal_period_id=${PERIOD_ID}`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(entrySelect(client)).not.toContain('journal_entry_lines')
    expect(body.data[0]).not.toHaveProperty('lines')
  })

  it('with include=lines each entry carries its lines, every column GET /{id} returns, in sort_order', async () => {
    const client = makeClient({
      company_members: MEMBER,
      journal_entries: {
        data: [
          entry(ENTRY_A, '2026-05-13T10:00:00Z', {
            // The embed's order is not the verifikat's: the answer is.
            lines: [line(1, { account_number: '1930', credit_amount: 5000 }), line(0, { account_number: '6550', debit_amount: 5000, credit_amount: 0, dimensions: { '1': 'KS01', '20': 'SYD' }, cost_center: 'KS01' })],
          }),
          entry(ENTRY_B, '2026-05-12T10:00:00Z', { lines: [] }),
        ],
        error: null,
      },
    })
    const res = await get(`?include=lines&fiscal_period_id=${PERIOD_ID}&status=posted`)
    expect(res.status).toBe(200)
    const body = await res.json()

    const select = entrySelect(client)
    const embedded = select.match(/lines:journal_entry_lines\(([^)]*)\)/)?.[1].split(',').map((c) => c.trim())
    expect(embedded).toEqual(
      expect.arrayContaining(['id', 'account_number', 'debit_amount', 'credit_amount', 'line_description', 'currency', 'amount_in_currency', 'exchange_rate', 'tax_code', 'dimensions', 'cost_center', 'project', 'sort_order']),
    )
    const [a, b] = body.data
    expect(a.lines.map((l: { account_number: string }) => l.account_number)).toEqual(['6550', '1930'])
    expect(a.lines[0]).toMatchObject({ debit_amount: 5000, dimensions: { '1': 'KS01', '20': 'SYD' }, cost_center: 'KS01', sort_order: 0 })
    // An entry with no lines says so, rather than leaving the key out.
    expect(b.lines).toEqual([])

    // The company fence and the filters stay.
    const calls = client.calls.filter((c) => c.table === 'journal_entries')
    expect(calls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['company_id', COMPANY_ID] }))
    expect(calls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['fiscal_period_id', PERIOD_ID] }))
    expect(calls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['status', 'posted'] }))
  })

  it('pages with the same cursor as without include', async () => {
    makeClient({
      company_members: MEMBER,
      journal_entries: {
        data: [entry(ENTRY_A, '2026-05-13T10:00:00Z', { lines: [line(0)] }), entry(ENTRY_B, '2026-05-12T10:00:00Z', { lines: [line(1)] })],
        error: null,
      },
    })
    const body = await (await get('?include=lines&limit=1')).json()
    expect(body.data).toHaveLength(1)
    expect(body.data[0].id).toBe(ENTRY_A)
    expect(body.meta.next_cursor).toEqual(expect.any(String))

    makeClient({
      company_members: MEMBER,
      journal_entries: {
        data: [entry(ENTRY_A, '2026-05-13T10:00:00Z'), entry(ENTRY_B, '2026-05-12T10:00:00Z')],
        error: null,
      },
    })
    const plain = await (await get('?limit=1')).json()
    expect(body.meta.next_cursor).toBe(plain.meta.next_cursor)
  })

  it('a verifikat with more lines than one PostgREST page is read again in full, never cut', async () => {
    const cut = Array.from({ length: PAGE_SIZE }, (_, i) => line(i))
    const all = [...cut, line(PAGE_SIZE), line(PAGE_SIZE + 1)]
    const client = makeClient({
      company_members: MEMBER,
      journal_entries: { data: [entry(ENTRY_A, '2026-05-13T10:00:00Z', { lines: cut })], error: null },
      journal_entry_lines: [
        { data: all.slice(0, PAGE_SIZE), error: null },
        { data: all.slice(PAGE_SIZE), error: null },
      ],
    })
    const res = await get('?include=lines')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data[0].lines).toHaveLength(PAGE_SIZE + 2)
    expect(client.calls).toContainEqual(expect.objectContaining({ table: 'journal_entry_lines', method: 'in', args: ['journal_entry_id', [ENTRY_A]] }))
  })

  it('answers an error, not a cut verifikat, when the rest of a large one cannot be read', async () => {
    makeClient({
      company_members: MEMBER,
      journal_entries: { data: [entry(ENTRY_A, '2026-05-13T10:00:00Z', { lines: Array.from({ length: PAGE_SIZE }, (_, i) => line(i)) })], error: null },
      journal_entry_lines: { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } },
    })
    const res = await get('?include=lines')
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect((await res.json()).data).toBeUndefined()
  })
})

describe('the registered list documents include and the lines', () => {
  it('takes include=lines and answers optional lines with sort_order', () => {
    const endpoint = listEndpoints().find((e) => e.operation === 'journal-entries.list')!
    const query = endpoint.request!.query as z.ZodObject<z.ZodRawShape>
    expect(query.safeParse({ include: 'lines' }).success).toBe(true)
    expect(query.safeParse({ include: 'links' }).success).toBe(false)
    const item = (endpoint.response!.success as z.ZodObject<z.ZodRawShape>).shape.data as z.ZodArray<z.ZodObject<z.ZodRawShape>>
    const lines = item.element.shape.lines as z.ZodOptional<z.ZodArray<z.ZodObject<z.ZodRawShape>>>
    expect(lines.unwrap().element.shape).toHaveProperty('sort_order')
    expect(lines.unwrap().element.shape).toHaveProperty('dimensions')
  })
})
