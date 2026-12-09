import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockFrom = vi.fn()
const mockAuth = vi.fn()
const listPurchases = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: vi.fn(),
    auth: { getUser: () => mockAuth(), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
  }),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/bookkeeping/purchase-list', () => ({
  listPurchases: (...args: unknown[]) => listPurchases(...args),
}))

import { GET } from '../route'

const PERIOD = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
const URL_OF = (query: string) => `http://localhost/api/bookkeeping/purchases${query}`

/** fiscal_periods answers `period` for maybeSingle, after recording the company filter. */
function periodTable(period: Record<string, unknown> | null, error: { message: string } | null = null) {
  const eqs: unknown[][] = []
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.eq = (...args: unknown[]) => {
    eqs.push(args)
    return chain
  }
  chain.maybeSingle = () => Promise.resolve({ data: period, error })
  return { chain, eqs }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
})

describe('GET /api/bookkeeping/purchases', () => {
  it('returns 401 when not authenticated, before any read', async () => {
    mockAuth.mockResolvedValue({ data: { user: null } })
    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)
    expect(response.status).toBe(401)
    expect(mockFrom).not.toHaveBeenCalled()
    expect(listPurchases).not.toHaveBeenCalled()
  })

  it('returns 400 without a fiscal year, or with one that is not an id', async () => {
    expect((await GET(new Request(URL_OF('')), undefined as never)).status).toBe(400)
    expect((await GET(new Request(URL_OF('?fiscal_period_id=2026')), undefined as never)).status).toBe(400)
    expect(listPurchases).not.toHaveBeenCalled()
  })

  it("returns 404 for a year that is not the company's", async () => {
    const { chain, eqs } = periodTable(null)
    mockFrom.mockReturnValue(chain)
    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)
    expect(response.status).toBe(404)
    expect(eqs).toContainEqual(['company_id', 'company-1'])
    expect(listPurchases).not.toHaveBeenCalled()
  })

  it("lists the year's purchases", async () => {
    const { chain } = periodTable({ id: PERIOD, period_start: '2026-01-01', period_end: '2026-12-31' })
    mockFrom.mockReturnValue(chain)
    const rows = [{ id: 'je-1', amount: 500 }]
    listPurchases.mockResolvedValue({ rows })

    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: { rows } })
    expect(listPurchases).toHaveBeenCalledWith(expect.anything(), 'company-1', { id: PERIOD, start: '2026-01-01', end: '2026-12-31' })
  })

  it('answers a failed read as an error, never an empty list', async () => {
    const { chain } = periodTable({ id: PERIOD, period_start: '2026-01-01', period_end: '2026-12-31' })
    mockFrom.mockReturnValue(chain)
    listPurchases.mockRejectedValue(new Error('get_entries_with_account_lines failed'))
    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)
    expect(response.status).toBe(500)
  })
})
