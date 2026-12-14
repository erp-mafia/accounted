/**
 * The fyllnadsinbetalning estimate through the v1 door of the operation
 * registry (src/lib/operations/deadlines.ts via lib/operations/v1.ts):
 *   GET /api/v1/companies/:companyId/deadlines/fyllnadsinbetalning
 *
 * The figures come from the loader the deadlines page reads
 * (lib/tax/fyllnadsinbetalning-estimate.ts, tested there); here the door:
 * the key and its scope, the request contract, the refusals and the wire
 * shape.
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
const loadMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/tax/fyllnadsinbetalning-estimate', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tax/fyllnadsinbetalning-estimate')>('@/lib/tax/fyllnadsinbetalning-estimate')
  return { ...actual, loadFyllnadsinbetalningEstimate: loadMock }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET } from '../fyllnadsinbetalning/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = '22222222-2222-4222-8222-222222222222'
const MEMBER = { data: { company_id: COMPANY_ID, role: 'member' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/deadlines/fyllnadsinbetalning`
const params = { params: Promise.resolve({ companyId: COMPANY_ID }) }

const ESTIMATE = {
  fiscalYear: { id: PERIOD_ID, name: '2026', start: '2026-01-01', end: '2026-12-31' },
  preliminary: true,
  bolagsskatt: 103000,
  sarskildLoneskatt: null,
  estimatedTax: 103000,
  debited: { amount: 60000, source: 'skattekonto' },
  remaining: 43000,
  over30k: { amount: 13000, dueDate: '2027-02-12' },
  rest: { amount: 30000, dueDate: '2027-05-03' },
}

function request(query = ''): Request {
  return new Request(`${BASE}${query}`, { headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } })
}

function useKey(scopes: string[]) {
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes,
    mode: 'live',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-01-20T10:00:00Z'))
  useKey(['reports:read'])
  mockServiceClient.mockReturnValue(createTableMockSupabase({ company_members: MEMBER }).supabase)
  loadMock.mockResolvedValue(ESTIMATE)
})

describe('GET /api/v1/companies/:companyId/deadlines/fyllnadsinbetalning', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await GET(request(), params)).status).toBe(401)
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('403 without reports:read', async () => {
    useKey(['transactions:read'])
    expect((await GET(request(), params)).status).toBe(403)
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('400 on a fiscal_period_id that is not a uuid, or an unknown parameter', async () => {
    expect((await GET(request('?fiscal_period_id=2026'), params)).status).toBe(400)
    expect((await GET(request('?year=2026'), params)).status).toBe(400)
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('404 for a räkenskapsår the company does not have', async () => {
    loadMock.mockResolvedValue('not_found')
    const res = await GET(request(`?fiscal_period_id=${PERIOD_ID}`), params)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PERIOD_NOT_FOUND')
  })

  it('409 for a räkenskapsår that has not ended: no estimate is made for a running year', async () => {
    loadMock.mockResolvedValue('not_ended')
    const res = await GET(request(`?fiscal_period_id=${PERIOD_ID}`), params)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('FYLLNADSINBETALNING_YEAR_NOT_ENDED')
  })

  it("answers the deadlines page's figures for the year asked for, renamed for the wire", async () => {
    const res = await GET(request(`?fiscal_period_id=${PERIOD_ID}`), params)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      estimate: {
        fiscal_year: { fiscal_period_id: PERIOD_ID, name: '2026', start: '2026-01-01', end: '2026-12-31' },
        preliminary: true,
        bolagsskatt: 103000,
        sarskild_loneskatt: null,
        estimated_tax: 103000,
        debited_f_skatt: { amount: 60000, source: 'skattekonto' },
        remaining: 43000,
        over_30000: { amount: 13000, due_date: '2027-02-12' },
        up_to_30000: { amount: 30000, due_date: '2027-05-03' },
      },
    })
    expect(loadMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, { fiscalPeriodId: PERIOD_ID, todayIso: '2027-01-20' })
  })

  it('answers estimate null when there is nothing to estimate (no INK2 form, no ended year)', async () => {
    loadMock.mockResolvedValue(null)
    const res = await GET(request(), params)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ estimate: null })
    expect(loadMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, { fiscalPeriodId: undefined, todayIso: '2027-01-20' })
  })
})
