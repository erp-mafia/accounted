import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest } from '@/tests/helpers'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/bokslut/leasing/register', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/leasing/register')>()),
  bookFinanceLeaseYear: vi.fn(),
}))

import { requireAuth } from '@/lib/auth/require-auth'
import { FinanceLeaseError, bookFinanceLeaseYear } from '@/lib/bokslut/leasing/register'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { POST } from '../route'

const supabase = {}
const PERIOD = '5b0f8a8e-8d2a-4d4f-9a55-0f0b8b8f6a11'
const post = (payload: unknown) =>
  POST(createMockRequest('/api/bookkeeping/finance-leases/book', { method: 'POST', body: payload }), {
    params: Promise.resolve({}),
  } as never)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', 'true')
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null } as never)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/bookkeeping/finance-leases/book', () => {
  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never)
    expect((await post({ fiscal_period_id: PERIOD })).status).toBe(401)
    expect(bookFinanceLeaseYear).not.toHaveBeenCalled()
  })

  it('is closed while the flag is off', async () => {
    vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', '')
    expect((await post({ fiscal_period_id: PERIOD })).status).toBe(503)
  })

  it('returns 400 without a financial year', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ fiscal_period_id: 'not-a-uuid' })).status).toBe(400)
  })

  it('returns 404 for a financial year outside the company', async () => {
    vi.mocked(bookFinanceLeaseYear).mockRejectedValue(new FinanceLeaseError('FINANCE_LEASE_NO_PERIOD'))
    const res = await post({ fiscal_period_id: PERIOD })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('FINANCE_LEASE_NO_PERIOD')
  })

  it('maps a year already booked and an unbooked earlier start to 409', async () => {
    vi.mocked(bookFinanceLeaseYear).mockRejectedValueOnce(new FinanceLeaseError('FINANCE_LEASE_YEAR_ALREADY_POSTED'))
    expect((await post({ fiscal_period_id: PERIOD })).status).toBe(409)
    vi.mocked(bookFinanceLeaseYear).mockRejectedValueOnce(
      new FinanceLeaseError('FINANCE_LEASE_START_NOT_BOOKED', { leases: ['Grävmaskin'] }),
    )
    const res = await post({ fiscal_period_id: PERIOD })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('FINANCE_LEASE_START_NOT_BOOKED')
  })

  it('answers with the sentence that names the lease, in both languages', async () => {
    vi.mocked(bookFinanceLeaseYear).mockRejectedValueOnce(
      new FinanceLeaseError(
        'FINANCE_LEASE_STARTED_BEFORE_K3',
        { leases: ['Grävmaskin'] },
        { sv: 'Leasingavtalet Grävmaskin började före det första räkenskapsåret enligt K3.', en: 'The lease Grävmaskin began before the first year under K3.' },
      ),
    )
    const res = await post({ fiscal_period_id: PERIOD })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatchObject({
      code: 'FINANCE_LEASE_STARTED_BEFORE_K3',
      message: 'Leasingavtalet Grävmaskin började före det första räkenskapsåret enligt K3.',
      message_en: 'The lease Grävmaskin began before the first year under K3.',
      details: { leases: ['Grävmaskin'] },
    })
  })

  it.each(['FINANCE_LEASE_NOT_K3', 'FINANCE_LEASE_ACCOUNT_VAT', 'FINANCE_LEASE_STALE', 'FINANCE_LEASE_STARTED_BEFORE_K3', 'FINANCE_LEASE_START_YEAR_BOOKED'] as const)(
    'maps %s to 409',
    async (code) => {
      vi.mocked(bookFinanceLeaseYear).mockRejectedValueOnce(new FinanceLeaseError(code))
      const res = await post({ fiscal_period_id: PERIOD })
      expect(res.status).toBe(409)
      expect((await res.json()).error.code).toBe(code)
    },
  )

  it('answers a booking commit_finance_lease_year refuses behind a lock as 400 PERIOD_LOCKED, not a 500', async () => {
    vi.mocked(bookFinanceLeaseYear).mockRejectedValueOnce(
      new BookkeepingDatabaseError('commit_finance_lease_year', 'Cannot book finance leases in a locked or closed fiscal period', '23514'),
    )
    const res = await post({ fiscal_period_id: PERIOD })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('PERIOD_LOCKED')
  })

  it('books the year and answers its verifikat', async () => {
    vi.mocked(bookFinanceLeaseYear).mockResolvedValue({
      initialEntries: [{ id: 'start-1', voucher_series: 'A', voucher_number: 7 }],
      yearEndEntry: { id: 'ye-1', voucher_series: 'A', voucher_number: 90 },
    } as never)
    const res = await post({ fiscal_period_id: PERIOD })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      initial_entries: [{ journal_entry_id: 'start-1', voucher_series: 'A', voucher_number: 7 }],
      year_end_entry: { journal_entry_id: 'ye-1', voucher_series: 'A', voucher_number: 90 },
    })
    expect(bookFinanceLeaseYear).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', PERIOD)
  })
})
