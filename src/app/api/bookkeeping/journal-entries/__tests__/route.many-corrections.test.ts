/**
 * The default verifikat view for a company with many corrections.
 *
 * That view folds a corrected original and its storno into the correction.
 * The list read every posted correction of the company first and wrote the
 * originals' ids into its own request, twice, and supabase-js puts filters in
 * the GET query string: about 78 characters per correction. With a hundred
 * corrections a search, a voucher or text sort, the who filter or a list over
 * every year ran past the gateway's limit and the view answered 500. The fake
 * gateway (tests/gateway-supabase.ts) refuses a URL past a self-hosted Kong's
 * 8 KB, the stricter of the two limits.
 *
 * Which verifikat the fold leaves is asked of a real PostgREST in
 * tests/tool-pg/verifikat-correction-fold.tool.test.ts: the fake does not
 * model a filtered join.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseJsonResponse } from '@/tests/helpers'
import { createGatewaySupabase, GATEWAY_URL_LIMIT } from '@/tests/gateway-supabase'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))

import { GET } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'

type Row = Record<string, unknown>

const COMPANY = '5b0c3c1e-0000-4000-8000-000000000001'
const PERIOD = '5b0c3c1e-0000-4000-8000-000000000002'
const uuid = (n: number, prefix: string) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`

/** `count` corrected verifikat: each an original, its storno and the posted correction. */
function correctedVerifikat(count: number): Row[] {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1
    const row = { company_id: COMPANY, fiscal_period_id: PERIOD, voucher_series: 'A', entry_date: '2026-03-20', description: `Hyra ${n}` }
    const original = uuid(n, '0a0a0a0a')
    return [
      { ...row, id: original, voucher_number: 3 * n, source_type: 'manual', status: 'reversed', reverses_id: null, correction_of_id: null },
      { ...row, id: uuid(n, '0b0b0b0b'), voucher_number: 3 * n + 1, source_type: 'storno', status: 'posted', reverses_id: original, correction_of_id: null },
      { ...row, id: uuid(n, '0c0c0c0c'), voucher_number: 3 * n + 2, source_type: 'correction', status: 'posted', reverses_id: null, correction_of_id: original },
    ]
  }).flat()
}

/** One request of the default view against a company with `count` corrections. */
async function list(count: number, params: Record<string, string>) {
  const gateway = createGatewaySupabase({ journal_entries: correctedVerifikat(count) })
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1', email: 't@t.se' }, supabase: gateway.supabase } as never)
  vi.mocked(getActiveCompanyId).mockResolvedValue(COMPANY)
  const query = new URLSearchParams({ exclude_draft: 'true', collapse_corrections: 'true', limit: '50', ...params })
  const response = await GET(new Request(`http://localhost/api/bookkeeping/journal-entries?${query}`), { params: Promise.resolve({}) })
  const { status } = await parseJsonResponse(response)
  return { status, requests: gateway.requestsTo('journal_entries'), unmodelled: gateway.unmodelled }
}

/** Every shape of the view that the list's own query answers, not the related-verifikat RPC. */
const VIEWS: [string, Record<string, string>][] = [
  ['a text searched for', { period_id: PERIOD, sort_by: 'date_desc', search: 'hyra' }],
  ['an account searched for in every year', { sort_by: 'date_desc', search: '1930' }],
  ['sorted by voucher', { period_id: PERIOD, sort_by: 'voucher_asc' }],
  ['sorted by text', { period_id: PERIOD, sort_by: 'description_asc' }],
  ['booked by a person', { period_id: PERIOD, sort_by: 'date_desc', who: 'person' }],
  ['every year', { sort_by: 'date_desc' }],
  ['a page far down', { sort_by: 'date_desc', offset: '1000' }],
]

describe('GET /api/bookkeeping/journal-entries: the default view of a company with many corrections', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each(VIEWS)('answers with 150 corrections: %s', async (_what, params) => {
    const { status, requests, unmodelled } = await list(150, params)

    expect(status).toBe(200)
    expect(Math.max(...requests.map((r) => r.url.length))).toBeLessThanOrEqual(GATEWAY_URL_LIMIT)
    expect(unmodelled).toEqual([])
  })

  it.each(VIEWS)('sends one and the same request however many corrections there are: %s', async (_what, params) => {
    const none = await list(0, params)
    const many = await list(150, params)

    expect(many.requests.map((r) => r.url)).toEqual(none.requests.map((r) => r.url))
    expect(many.requests).toHaveLength(1)
  })
})
