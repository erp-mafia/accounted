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
import { draftVoucherPreviewUrl, draftVoucherPreviewer, fetchDraftVoucherPreview } from '../draft-voucher-preview'

// A company whose default series is A, with a draft given series K, dated in
// the fiscal year after today's: the reported case. Each table answers by the
// eq() filters it was asked with, so the route's answer depends on the query.
const TODAY_PERIOD = '11111111-1111-4111-8111-111111111111'
const DRAFT_PERIOD = '22222222-2222-4222-8222-222222222222'
const LAST_NUMBER: Record<string, Record<string, number>> = {
  [TODAY_PERIOD]: { A: 30, K: 9 },
  [DRAFT_PERIOD]: { A: 3, K: 7 },
}

function chainFor(table: string) {
  const filters: Record<string, unknown> = {}
  const chain: Record<string, unknown> = {}
  chain.select = vi.fn().mockReturnValue(chain)
  chain.lte = vi.fn().mockReturnValue(chain)
  chain.gte = vi.fn().mockReturnValue(chain)
  chain.eq = vi.fn((col: string, val: unknown) => {
    filters[col] = val
    return chain
  })
  chain.maybeSingle = vi.fn(async () => {
    if (table === 'fiscal_periods') {
      return { data: { id: (filters.id as string | undefined) ?? TODAY_PERIOD }, error: null }
    }
    if (table === 'company_settings') {
      return { data: { default_voucher_series: 'A', default_voucher_series_per_source_type: {} }, error: null }
    }
    if (table === 'voucher_sequences') {
      const n = LAST_NUMBER[filters.fiscal_period_id as string]?.[filters.voucher_series as string]
      return { data: n == null ? null : { last_number: n }, error: null }
    }
    throw new Error(`Unexpected table: ${table}`)
  })
  return chain
}

async function routeFetch(url: string) {
  return GET(new Request(`http://localhost${url}`), { params: Promise.resolve({}) })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockFrom.mockImplementation((table: string) => chainFor(table))
  vi.stubGlobal('fetch', vi.fn((url: string) => routeFetch(url)))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const draft = { fiscal_period_id: DRAFT_PERIOD, voucher_series: 'K' }

describe('draftVoucherPreviewUrl', () => {
  it("asks for the draft's own series and fiscal period", () => {
    const url = new URL(draftVoucherPreviewUrl(draft), 'http://localhost')
    expect(url.pathname).toBe('/api/bookkeeping/voucher-sequences/next')
    expect(url.searchParams.get('series')).toBe('K')
    expect(url.searchParams.get('period_id')).toBe(DRAFT_PERIOD)
  })

  it('asks for series A when the draft has none, as commit_journal_entry numbers it', () => {
    const url = new URL(draftVoucherPreviewUrl({ fiscal_period_id: DRAFT_PERIOD, voucher_series: null as unknown as string }), 'http://localhost')
    expect(url.searchParams.get('series')).toBe('A')
  })
})

describe('fetchDraftVoucherPreview against the next-number route', () => {
  it('predicts the verifikat the draft becomes, not the company default in today\'s period', async () => {
    // What the confirm asked before: no query, so the default series in today's period.
    const before = await (await routeFetch('/api/bookkeeping/voucher-sequences/next')).json()
    expect(`${before.data.series}${before.data.next}`).toBe('A31')

    // The draft is numbered in K in its own period, where K7 is the last one.
    await expect(fetchDraftVoucherPreview(draft)).resolves.toBe('K8')
  })

  it('gives the first number of a series the draft opens in its period', async () => {
    await expect(fetchDraftVoucherPreview({ fiscal_period_id: DRAFT_PERIOD, voucher_series: 'M' })).resolves.toBe('M1')
  })

  it('gives no prediction when the route refuses the query', async () => {
    await expect(fetchDraftVoucherPreview({ fiscal_period_id: DRAFT_PERIOD, voucher_series: 'kk' })).resolves.toBeNull()
  })
})

describe('draftVoucherPreviewer', () => {
  it("shows only the latest confirm's preview when an earlier answer lands late", async () => {
    // The K draft's answer is held back until after the A draft's confirm opened and answered.
    let releaseK: () => void = () => {}
    const kHeld = new Promise<void>((resolve) => {
      releaseK = resolve
    })
    let kAnswered: Promise<unknown> = Promise.resolve()
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (new URL(url, 'http://localhost').searchParams.get('series') !== 'K') return routeFetch(url)
      const answer = kHeld.then(() => routeFetch(url))
      kAnswered = answer
      return answer
    }))
    const shown: (string | null)[] = []
    const preview = draftVoucherPreviewer((voucher) => shown.push(voucher))

    preview(draft)
    preview({ fiscal_period_id: DRAFT_PERIOD, voucher_series: 'A' })
    await vi.waitFor(() => expect(shown).toEqual([null, null, 'A4']))

    releaseK()
    await kAnswered
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(shown).toEqual([null, null, 'A4'])
  })

  it('shows the preview of a confirm opened alone', async () => {
    const shown: (string | null)[] = []
    draftVoucherPreviewer((voucher) => shown.push(voucher))(draft)
    await vi.waitFor(() => expect(shown).toEqual([null, 'K8']))
  })
})
