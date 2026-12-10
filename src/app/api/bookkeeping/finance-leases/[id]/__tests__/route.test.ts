import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest } from '@/tests/helpers'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/bokslut/leasing/register', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/leasing/register')>()),
  getFinanceLease: vi.fn(),
  deleteFinanceLease: vi.fn(),
}))

import { requireAuth } from '@/lib/auth/require-auth'
import { requireWritePermission } from '@/lib/auth/require-write'
import { FinanceLeaseError, deleteFinanceLease, getFinanceLease } from '@/lib/bokslut/leasing/register'
import { DELETE, GET } from '../route'

const supabase = {}
const get = (id = 'lease-1') =>
  GET(createMockRequest(`/api/bookkeeping/finance-leases/${id}`), { params: Promise.resolve({ id }) } as never)
const LEASE = '6f9d2c4e-1b7a-4e3f-8c21-9a5b0d7e3f12'
const remove = (id = LEASE) =>
  DELETE(createMockRequest(`/api/bookkeeping/finance-leases/${id}`, { method: 'DELETE' }), {
    params: Promise.resolve({ id }),
  } as never)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', 'true')
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null } as never)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/bookkeeping/finance-leases/[id]', () => {
  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never)
    expect((await get()).status).toBe(401)
  })

  it('is closed while the flag is off', async () => {
    vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', '')
    expect((await get()).status).toBe(503)
    expect(getFinanceLease).not.toHaveBeenCalled()
  })

  it('returns 404 for a lease outside the company', async () => {
    vi.mocked(getFinanceLease).mockRejectedValue(new FinanceLeaseError('FINANCE_LEASE_NOT_FOUND'))
    const res = await get('other')
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('FINANCE_LEASE_NOT_FOUND')
    expect(getFinanceLease).toHaveBeenCalledWith(supabase, 'company-1', 'other')
  })

  it('answers the lease and its schedule', async () => {
    vi.mocked(getFinanceLease).mockResolvedValue({
      row: { id: 'lease-1', name: 'Grävmaskin' },
      schedule: {
        presentValue: 1000,
        initialLiability: 1000,
        initialAsset: 1000,
        ratePerPeriod: 0.1,
        depreciationMonths: 36,
        rows: [{ index: 0, date: '2026-12-31', payment: 400, interest: 100, amortisation: 300, liability: 700, accrualFromMonth: 0, accrualToMonth: 12 }],
      },
    } as never)
    const res = await get()
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.lease.id).toBe('lease-1')
    expect(data.schedule).toEqual({
      initial_asset: 1000,
      initial_liability: 1000,
      depreciation_months: 36,
      rows: [{ index: 0, date: '2026-12-31', payment: 400, interest: 100, amortisation: 300, liability: 700 }],
    })
  })
})

describe('DELETE /api/bookkeeping/finance-leases/[id]', () => {
  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never)
    expect((await remove()).status).toBe(401)
    expect(deleteFinanceLease).not.toHaveBeenCalled()
  })

  it('is closed while the flag is off', async () => {
    vi.stubEnv('NEXT_PUBLIC_FINANCE_LEASE_ENABLED', '')
    expect((await remove()).status).toBe(503)
    expect(deleteFinanceLease).not.toHaveBeenCalled()
  })

  it('is refused to a member who may not write', async () => {
    vi.mocked(requireWritePermission).mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }),
    } as never)
    expect((await remove()).status).toBe(403)
    expect(deleteFinanceLease).not.toHaveBeenCalled()
  })

  it('answers a malformed id as not found, without reading', async () => {
    const res = await remove('lease-1')
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('FINANCE_LEASE_NOT_FOUND')
    expect(deleteFinanceLease).not.toHaveBeenCalled()
  })

  it('returns 404 for a lease outside the company', async () => {
    vi.mocked(deleteFinanceLease).mockRejectedValue(new FinanceLeaseError('FINANCE_LEASE_NOT_FOUND'))
    const res = await remove()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('FINANCE_LEASE_NOT_FOUND')
  })

  it('keeps a lease whose start is booked: 409', async () => {
    vi.mocked(deleteFinanceLease).mockRejectedValue(new FinanceLeaseError('FINANCE_LEASE_BOOKED', { lease: 'Grävmaskin' }))
    const res = await remove()
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error.code).toBe('FINANCE_LEASE_BOOKED')
    expect(error.details).toEqual({ lease: 'Grävmaskin' })
  })

  it('deletes a lease whose start is not booked', async () => {
    vi.mocked(deleteFinanceLease).mockResolvedValue(undefined)
    const res = await remove()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ id: LEASE })
    expect(deleteFinanceLease).toHaveBeenCalledWith(supabase, 'company-1', LEASE)
  })
})
