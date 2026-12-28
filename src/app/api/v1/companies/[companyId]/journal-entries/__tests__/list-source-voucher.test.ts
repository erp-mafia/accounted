/**
 * GET /journal-entries: each verifikat with the series and number it had in
 * the system it was imported from, and a filter on them, so the original
 * numbers of a moved year read page by page against the ids. A verifikat
 * without an original number says null, never the number it got here.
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
vi.mock('@/lib/suggestion-log/receipts', async (load) => ({
  ...(await load<typeof import('@/lib/suggestion-log/receipts')>()), getDecisionReceipts: vi.fn(async () => []),
}))
vi.mock('@/lib/links/voucher-links', async (load) => ({
  ...(await load<typeof import('@/lib/links/voucher-links')>()), getVoucherLinks: vi.fn(async () => []),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { listEndpoints } from '@/lib/api/v1/registry'
import { GET as listEntries } from '../route'
import { GET as getEntry } from '../[id]/route'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MEMBER = { data: { company_id: COMPANY_ID, user_id: 'user-1', role: 'owner' }, error: null }
const entryId = (n: number) => `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, '0')}`

function entry(n: number, over: Record<string, unknown> = {}) {
  return {
    id: entryId(n), fiscal_period_id: PERIOD_ID, voucher_series: 'A', voucher_number: n, entry_date: '2025-03-04',
    description: 'Dagskassa', status: 'posted', source_type: 'import', source_id: null, notes: null, reverses_id: null,
    reversed_by_id: null, correction_of_id: null, created_at: '2026-12-01T08:00:00.123456+00:00', updated_at: '2026-12-01T08:00:00Z',
    source_voucher_series: 'A', source_voucher_number: n, ...over,
  }
}

function books(entries: unknown) {
  const mock = createTableMockSupabase({ company_members: MEMBER, journal_entries: { data: entries, error: null } })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

const URL_BASE = `http://localhost/api/v1/companies/${COMPANY_ID}/journal-entries`
const list = (query = '', headers: Record<string, string> = { Authorization: 'Bearer test-fixture-not-a-real-key' }) =>
  listEntries(new Request(`${URL_BASE}${query}`, { headers }), { params: Promise.resolve({ companyId: COMPANY_ID }) })
const eqs = (mock: ReturnType<typeof books>) => mock.findCalls('journal_entries', 'eq')

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1', scopes: ['reports:read'], mode: 'live' })
})

describe('GET /journal-entries: the original series and number', () => {
  it('answers them beside the number the verifikat has here', async () => {
    const mock = books([entry(47, { source_voucher_number: 31 })])
    const body = await (await list(`?fiscal_period_id=${PERIOD_ID}&status=posted`)).json()
    expect(body.data[0]).toMatchObject({
      id: entryId(47), voucher_series: 'A', voucher_number: 47, source_voucher_series: 'A', source_voucher_number: 31,
    })
    const selected = String(mock.findCall('journal_entries', 'select')?.[0]).split(',').map((column) => column.trim())
    expect(selected).toEqual(expect.arrayContaining(['source_voucher_series', 'source_voucher_number']))
  })

  it('says null for a verifikat without one, and keeps the series of a file that numbers none', async () => {
    books([
      entry(3, { source_type: 'manual', source_voucher_series: null, source_voucher_number: null }),
      entry(2, { source_voucher_series: 'K', source_voucher_number: null }),
      entry(1, { source_voucher_series: null, source_voucher_number: 0 }),
    ])
    const { data } = await (await list()).json()
    expect(data.map((e: Record<string, unknown>) => [e.source_voucher_series, e.source_voucher_number]))
      .toEqual([[null, null], ['K', null], [null, 0]])
  })

  it('finds the verifikat an original number became, within the company', async () => {
    const mock = books([entry(47, { source_voucher_number: 31 })])
    const res = await list(`?fiscal_period_id=${PERIOD_ID}&status=posted&source_voucher_series=A&source_voucher_number=31`)
    expect(res.status).toBe(200)
    expect(eqs(mock)).toEqual(expect.arrayContaining([
      ['company_id', COMPANY_ID], ['fiscal_period_id', PERIOD_ID], ['status', 'posted'],
      ['source_voucher_series', 'A'], ['source_voucher_number', 31],
    ]))
  })

  it('takes the series as the file wrote it, and the number 0', async () => {
    const mock = books([])
    await list('?source_voucher_series=l%C3%B6n&source_voucher_number=0')
    expect(eqs(mock)).toEqual(expect.arrayContaining([['source_voucher_series', 'lön'], ['source_voucher_number', 0]]))
  })

  it('asks for neither when neither is given', async () => {
    const mock = books([])
    await list()
    expect(eqs(mock).filter(([column]) => String(column).startsWith('source_voucher'))).toEqual([])
  })

  // An empty value read as 0, or as no filter, would answer another verifikat than the one asked for.
  it.each(['source_voucher_number=', 'source_voucher_number=%20', 'source_voucher_number=0x1F', 'source_voucher_number=A31',
    'source_voucher_number=1.5', 'source_voucher_number=-1', 'source_voucher_number=2147483648', 'source_voucher_series='])('400 VALIDATION_ERROR on %s, asking the database nothing', async (query) => {
    const mock = books([])
    const res = await list(`?${query}`)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(mock.calls.some((c) => c.table === 'journal_entries')).toBe(false)
  })

  // One import writes hundreds of verifikat in one transaction, so with one created_at.
  it('pages through verifikat an import booked at the same moment without losing or repeating one', async () => {
    const all = Array.from({ length: 5 }, (_, i) => entry(i + 1))
    books(all.slice(0, 3))
    const first = await (await list('?limit=2')).json()
    expect(first.data.map((e: { source_voucher_number: number }) => e.source_voucher_number)).toEqual([1, 2])

    const next = books(all.slice(2))
    const second = await (await list(`?limit=2&cursor=${first.meta.next_cursor}`)).json()
    expect(second.data.map((e: { source_voucher_number: number }) => e.source_voucher_number)).toEqual([3, 4])
    // One more than the page, in the order the cursor is a place in.
    expect(next.findCalls('journal_entries', 'limit')).toEqual([[3]])
    expect(next.findCalls('journal_entries', 'order')).toEqual([['created_at', { ascending: false }], ['id', { ascending: true }]])
    // The whole microsecond timestamp, and the id where it is the same.
    expect(next.findCall('journal_entries', 'or')).toEqual([
      `created_at.lt.${all[1].created_at},and(created_at.eq.${all[1].created_at},id.gt.${all[1].id})`])
  })

  it('401 without an API key', async () => {
    books([])
    expect((await list('?source_voucher_number=31', {})).status).toBe(401)
  })
})

describe('a verifikat that was reversed keeps its original number', () => {
  it('is listed as reversed, and can be asked for', async () => {
    const mock = books([entry(1, { status: 'reversed' })])
    const res = await list('?status=reversed')
    expect(res.status).toBe(200)
    expect((await res.json()).data[0].status).toBe('reversed')
    expect(eqs(mock)).toContainEqual(['status', 'reversed'])
  })
})

describe('GET /journal-entries/{id}', () => {
  it('answers the original series and number too', async () => {
    const mock = createTableMockSupabase({ company_members: MEMBER, journal_entries: { data: { ...entry(47, { source_voucher_number: 31 }), lines: [] }, error: null } })
    mockServiceClient.mockReturnValue(mock.supabase)
    const res = await getEntry(new Request(`${URL_BASE}/${entryId(47)}`, { headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } }),
      { params: Promise.resolve({ companyId: COMPANY_ID, id: entryId(47) }) })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ source_voucher_series: 'A', source_voucher_number: 31 })
    expect(mock.findCall('journal_entries', 'select')?.[0]).toContain('source_voucher_series, source_voucher_number')
  })
})

describe('the registered contract', () => {
  const itemOf = (operation: string) => {
    const endpoint = listEndpoints().find((e) => e.operation === operation)!
    const data = (endpoint.response.success as z.ZodObject<z.ZodRawShape>).shape.data
    return (data instanceof z.ZodArray ? data.element : data) as z.ZodObject<z.ZodRawShape>
  }

  it.each(['journal-entries.list', 'journal-entries.get'])('%s says what a missing original number means, and that a verifikat can be reversed', (operation) => {
    const { source_voucher_number: number, source_voucher_series: series, status } = itemOf(operation).shape as Record<string, z.ZodType>
    expect(number.safeParse(null).success && series.safeParse(null).success).toBe(true)
    expect(number.description).toMatch(/null/i)
    expect(status.safeParse('reversed').success).toBe(true)
  })
})
