import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

vi.mock('@/lib/reports/opening-balances', () => ({
  getOpeningBalances: vi.fn(),
}))

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { getOpeningBalances } from '@/lib/reports/opening-balances'
import { GET } from '../route'

function request(searchParams: Record<string, string>) {
  return createMockRequest('/api/bookkeeping/account-balances', { searchParams })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getOpeningBalances).mockResolvedValue({
    balances: new Map(),
    obEntryId: null,
  })
})

describe('GET /api/bookkeeping/account-balances', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    expect((await GET(request({ accounts: '1930', as_of: '2026-06-30' }), {
      params: Promise.resolve({}),
    })).status).toBe(401)
  })

  it('returns 400 for an invalid account number', async () => {
    const { supabase } = createQueuedMockSupabase()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    expect((await GET(request({ accounts: 'not-an-account', as_of: '2026-06-30' }), {
      params: Promise.resolve({}),
    })).status).toBe(400)
  })

  // No ingående balans to start from: the voucher form shows no figure. A 0
  // beside 1930 reads as an empty bank account.
  it('answers no balance (null), never 0, when no fiscal period contains the date', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const { status, body } = await parseJsonResponse<{
      data: Array<{ account_number: string; balance: number | null }>
    }>(await GET(request({ accounts: '1930,3010', as_of: '2026-06-30' }), {
      params: Promise.resolve({}),
    }))

    expect(status).toBe(200)
    expect(body.data).toEqual([
      { account_number: '1930', balance: null },
      { account_number: '3010', balance: null },
    ])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  // A date being typed in the voucher form (a cleared field, or a year still
  // short of four digits) and a date that does not exist are refused, not
  // answered with a balance for some other day.
  it.each(['', '2026-02-31', '0002-12-31', '31/12/2026'])('returns 400 for an as_of that is not a real date: %j', async (asOf) => {
    const { supabase } = createQueuedMockSupabase()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const response = await GET(request({ accounts: '1930', as_of: asOf }), { params: Promise.resolve({}) })

    expect(response.status).toBe(400)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('combines opening balances with aggregated period activity', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      {
        data: {
          id: 'period-1',
          period_start: '2026-01-01',
          period_end: '2026-12-31',
          opening_balance_entry_id: 'opening-1',
        },
      },
      { data: [{ account_number: '1930', account_class: 1 }] },
      { data: [{ account_number: '1930', debit: 250, credit: 50 }] },
    ])
    vi.mocked(getOpeningBalances).mockResolvedValue({
      balances: new Map([['1930', { debit: 1_000, credit: 0 }]]),
      obEntryId: 'opening-1',
    })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const { status, body } = await parseJsonResponse<{
      data: Array<{ account_number: string; balance: number }>
    }>(await GET(request({ accounts: '1930', as_of: '2026-06-30' }), {
      params: Promise.resolve({}),
    }))

    expect(status).toBe(200)
    expect(body.data).toEqual([{ account_number: '1930', balance: 1_200 }])
    expect(supabase.rpc).toHaveBeenCalledWith('get_account_period_activity', {
      p_company_id: 'company-1',
      p_start: '2026-01-01',
      p_end: '2026-06-30',
      p_accounts: ['1930'],
      p_exclude_journal_entry_id: 'opening-1',
    })
  })
})

// A voucher dated after today (the year-end voucher on 31 December, booked in
// December) books against the balance on its own date. The form asked for
// that date and was refused with 400, then showed 0 kr on every account.
describe('GET /api/bookkeeping/account-balances: a date after today', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-13T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('answers the balance on that date inside its fiscal year', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      {
        data: {
          id: 'period-2026',
          period_start: '2026-01-01',
          period_end: '2026-12-31',
          opening_balance_entry_id: 'opening-1',
        },
      },
      { data: [{ account_number: '1930', account_class: 1 }, { account_number: '6110', account_class: 6 }] },
      // Posted through 31 December, a voucher already dated 22 December included.
      {
        data: [
          { account_number: '1930', debit: 40_000, credit: 12_500.5 },
          { account_number: '6110', debit: 3_200, credit: 0 },
        ],
      },
    ])
    vi.mocked(getOpeningBalances).mockResolvedValue({
      balances: new Map([['1930', { debit: 100_000, credit: 0 }]]),
      obEntryId: 'opening-1',
    })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const { status, body } = await parseJsonResponse<{
      data: Array<{ account_number: string; balance: number | null }>
    }>(await GET(request({ accounts: '1930,6110', as_of: '2026-12-31' }), {
      params: Promise.resolve({}),
    }))

    expect(status).toBe(200)
    expect(body.data).toEqual([
      { account_number: '1930', balance: 127_499.5 },
      { account_number: '6110', balance: 3_200 },
    ])
    expect(supabase.rpc).toHaveBeenCalledWith('get_account_period_activity', {
      p_company_id: 'company-1',
      p_start: '2026-01-01',
      p_end: '2026-12-31',
      p_accounts: ['1930', '6110'],
      p_exclude_journal_entry_id: 'opening-1',
    })
  })

  it('answers no balance for a date after today that no fiscal year holds yet', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })

    const { status, body } = await parseJsonResponse<{
      data: Array<{ account_number: string; balance: number | null }>
    }>(await GET(request({ accounts: '1930', as_of: '2027-01-15' }), {
      params: Promise.resolve({}),
    }))

    expect(status).toBe(200)
    expect(body.data).toEqual([{ account_number: '1930', balance: null }])
  })
})
