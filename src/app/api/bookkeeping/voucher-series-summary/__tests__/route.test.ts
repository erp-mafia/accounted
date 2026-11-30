import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockFrom = vi.fn()
const mockRpc = vi.fn()
const mockAuth = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
    auth: { getUser: () => mockAuth(), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
  }),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../route'

const PERIOD = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
const URL_OF = (query: string) => `http://localhost/api/bookkeeping/voucher-series-summary${query}`

type Result = { data?: unknown; error?: unknown; count?: number | null }
type Call = [string, ...unknown[]]

/**
 * A builder that records its calls and answers, once awaited or asked for
 * one row, with what `answer` makes of the table and the calls.
 */
function builder(table: string, answer: (table: string, calls: Call[]) => Result) {
  const calls: Call[] = []
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'neq', 'gt', 'in', 'or', 'order', 'limit']) {
    chain[method] = (...args: unknown[]) => {
      calls.push([method, ...args])
      return chain
    }
  }
  chain.maybeSingle = () => Promise.resolve(answer(table, calls))
  chain.then = (resolve: (value: unknown) => void) => resolve(answer(table, calls))
  return chain
}

const has = (calls: Call[], method: string, ...args: unknown[]) =>
  calls.some(([m, ...rest]) => m === method && args.every((arg, i) => JSON.stringify(rest[i]) === JSON.stringify(arg)))

/** A year with series A 1-412 and B 1-30, 442 booked, 160 of them without a person. */
function ledger(overrides: { periodFound?: boolean; countError?: boolean } = {}) {
  return (table: string, calls: Call[]): Result => {
    if (table === 'fiscal_periods') return { data: overrides.periodFound === false ? null : { id: PERIOD }, error: null }
    if (table === 'voucher_sequences') return { data: [{ voucher_series: 'A' }, { voucher_series: 'B' }], error: null }
    if (table === 'journal_entries') {
      if (has(calls, 'select', 'id', { count: 'exact', head: true })) {
        if (overrides.countError) return { data: null, error: { message: 'unexpected failure' }, count: null }
        return { data: null, error: null, count: calls.some(([m]) => m === 'or') ? 160 : 442 }
      }
      const series = has(calls, 'eq', 'voucher_series', 'A') ? 'A' : 'B'
      const ascending = has(calls, 'order', 'voucher_number', { ascending: true })
      const number = ascending ? 1 : series === 'A' ? 412 : 30
      return { data: { voucher_number: number }, error: null }
    }
    return { data: null, error: null }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ data: { user: { id: 'user-1' } } })
  mockRpc.mockResolvedValue({ data: [], error: null })
})

describe('GET /api/bookkeeping/voucher-series-summary', () => {
  it('returns 401 when not authenticated, before any read', async () => {
    mockAuth.mockResolvedValue({ data: { user: null } })

    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)

    expect(response.status).toBe(401)
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('returns 400 without a fiscal year, or with one that is not an id', async () => {
    expect((await GET(new Request(URL_OF('')), undefined as never)).status).toBe(400)
    expect((await GET(new Request(URL_OF('?fiscal_period_id=2026')), undefined as never)).status).toBe(400)
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('returns 404 for a fiscal year that is not the company\'s', async () => {
    const answer = ledger({ periodFound: false })
    mockFrom.mockImplementation((table: string) => builder(table, answer))

    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)
    const body = await response.json()

    expect(response.status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(mockRpc).not.toHaveBeenCalled()
  })

  it('returns each series range, the gaps, and the booked and without-person counts', async () => {
    const answer = ledger()
    const tables: string[] = []
    mockFrom.mockImplementation((table: string) => {
      tables.push(table)
      return builder(table, answer)
    })
    mockRpc.mockImplementation((_name: string, args: { p_series: string }) =>
      Promise.resolve({ data: args.p_series === 'B' ? [{ gap_start: 12, gap_end: 12 }] : [], error: null }),
    )

    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({
      ranges: [
        { series: 'A', first: 1, last: 412 },
        { series: 'B', first: 1, last: 30 },
      ],
      gaps: 1,
      booked: 442,
      withoutPerson: 160,
    })
    // The gap check is the shared listing's, one call per series.
    expect(mockRpc).toHaveBeenCalledWith('detect_voucher_gaps', expect.objectContaining({ p_series: 'A', p_fiscal_period_id: PERIOD }))
    expect(mockRpc).toHaveBeenCalledWith('detect_voucher_gaps', expect.objectContaining({ p_series: 'B' }))
    // A fixed number of reads, none per verifikat: the year, the sequences,
    // the gap explanations, two counts and two edges per series.
    expect(tables.filter((t) => t === 'journal_entries')).toHaveLength(6)
  })

  it('returns 500 when a count cannot be read, never a line that claims less than it knows', async () => {
    const answer = ledger({ countError: true })
    mockFrom.mockImplementation((table: string) => builder(table, answer))

    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)

    expect(response.status).toBe(500)
  })

  it('returns 500 when the gap check fails, never "inga luckor" on a check that did not run', async () => {
    const answer = ledger()
    mockFrom.mockImplementation((table: string) => builder(table, answer))
    mockRpc.mockResolvedValue({ data: null, error: { message: 'unexpected failure' } })

    const response = await GET(new Request(URL_OF(`?fiscal_period_id=${PERIOD}`)), undefined as never)

    expect(response.status).toBe(500)
  })
})
