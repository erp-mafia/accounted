import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockFrom = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    from: (...args: unknown[]) => mockFrom(...args),
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } } }),
      mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) },
    },
  }),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '@/app/api/bookkeeping/voucher-sequences/next/route'
import { invoiceBookVoucherPreviewUrl } from '../book-voucher-preview'

// The reported case: a company whose default series is A and whose
// kundfakturor go in B. Each table answers by the filters it was asked with,
// so the route's answer depends on the query the confirm sends.
const PERIODS = [
  { id: '11111111-1111-4111-8111-111111111111', start: '2025-01-01', end: '2025-12-31' },
  { id: '22222222-2222-4222-8222-222222222222', start: '2026-01-01', end: '2026-12-31' },
]
const LAST_NUMBER: Record<string, Record<string, number>> = {
  [PERIODS[0].id]: { A: 210, B: 40 },
  [PERIODS[1].id]: { A: 53, B: 32 },
}

function chainFor(table: string) {
  const filters: Record<string, unknown> = {}
  const chain: Record<string, unknown> = {}
  chain.select = vi.fn().mockReturnValue(chain)
  for (const op of ['eq', 'lte', 'gte']) {
    chain[op] = vi.fn((col: string, val: unknown) => {
      filters[`${op}:${col}`] = val
      return chain
    })
  }
  chain.maybeSingle = vi.fn(async () => {
    if (table === 'fiscal_periods') {
      const date = filters['lte:period_start'] as string
      const period = PERIODS.find((p) => p.start <= date && p.end >= date)
      return { data: period ? { id: period.id } : null, error: null }
    }
    if (table === 'company_settings') {
      return {
        data: {
          default_voucher_series: 'A',
          default_voucher_series_per_source_type: { manual: 'A', invoice_created: 'B', invoice_paid: 'C' },
        },
        error: null,
      }
    }
    if (table === 'voucher_sequences') {
      const n = LAST_NUMBER[filters['eq:fiscal_period_id'] as string]?.[filters['eq:voucher_series'] as string]
      return { data: n == null ? null : { last_number: n }, error: null }
    }
    throw new Error(`Unexpected table: ${table}`)
  })
  return chain
}

async function preview(url: string): Promise<string> {
  const res = await GET(new Request(`http://localhost${url}`), { params: Promise.resolve({}) })
  const { data } = await res.json()
  return `${data.series}${data.next}`
}

beforeEach(() => {
  vi.clearAllMocks()
  mockFrom.mockImplementation((table: string) => chainFor(table))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-18T18:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('invoiceBookVoucherPreviewUrl', () => {
  it('asks for the source type and date the booking uses', () => {
    const url = new URL(invoiceBookVoucherPreviewUrl({ invoice_date: '2026-12-18' }), 'http://localhost')
    expect(url.pathname).toBe('/api/bookkeeping/voucher-sequences/next')
    expect(url.searchParams.get('source_type')).toBe('invoice_created')
    expect(url.searchParams.get('date')).toBe('2026-12-18')
  })
})

describe('the Bokför confirm against the next-number route', () => {
  it("names the kundfaktura series, not the company's default series", async () => {
    // What the confirm asked before: no query, so the default series A.
    await expect(preview('/api/bookkeeping/voucher-sequences/next')).resolves.toBe('A54')

    // The booking lands in B, where B32 is the last one.
    await expect(preview(invoiceBookVoucherPreviewUrl({ invoice_date: '2026-12-18' }))).resolves.toBe('B33')
  })

  it("numbers an invoice dated in an earlier year in that year's period", async () => {
    await expect(preview(invoiceBookVoucherPreviewUrl({ invoice_date: '2025-12-30' }))).resolves.toBe('B41')
  })
})
