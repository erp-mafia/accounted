import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { parseJsonResponse, createMockRouteParams, createQueuedMockSupabase } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
  getCompanyRole: vi.fn().mockResolvedValue({ ok: true, role: 'owner', companyId: 'company-1' }),
}))

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))

const changeCashAccountLedgers = vi.fn()
vi.mock('@/lib/cash-accounts/ledger-change', () => ({
  changeCashAccountLedgers: (...args: unknown[]) => changeCashAccountLedgers(...args),
}))

import { PATCH } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'

const ACCOUNT = '22222222-2222-4222-8222-222222222222'
const VIEW = { connection_id: null, moves: [{ cash_account_id: ACCOUNT, from_ledger: '1932', to_ledger: '1945' }] }

type ErrorBody = { error: { code: string } }

describe('PATCH /api/cash-accounts/[id]/ledger', () => {
  const request = (body: unknown, query = '') =>
    new Request(`http://localhost/api/cash-accounts/${ACCOUNT}/ledger${query}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    vi.mocked(requireAuth).mockResolvedValue({
      user: { id: 'user-1', email: 'test@test.se' } as never,
      supabase: mockSupabase as never,
      error: null,
    })
    changeCashAccountLedgers.mockResolvedValue({ ok: true, data: VIEW })
  })

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null as never,
      supabase: mockSupabase as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await PATCH(request({ ledger_account: '1945' }), createMockRouteParams({ id: ACCOUNT }))
    expect(res.status).toBe(401)
    expect(changeCashAccountLedgers).not.toHaveBeenCalled()
  })

  it('returns 400 for a body without an account number', async () => {
    const res = await PATCH(request({ ledger_account: 'abc' }), createMockRouteParams({ id: ACCOUNT }))
    expect(res.status).toBe(400)
    expect(changeCashAccountLedgers).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is no uuid and for an unknown account', async () => {
    const malformed = await PATCH(request({ ledger_account: '1945' }), createMockRouteParams({ id: 'nope' }))
    expect(malformed.status).toBe(404)
    changeCashAccountLedgers.mockResolvedValue({ ok: false, code: 'CASH_ACCOUNT_NOT_FOUND' })
    const unknown = await PATCH(request({ ledger_account: '1945' }), createMockRouteParams({ id: ACCOUNT }))
    expect(unknown.status).toBe(404)
  })

  it('changes the one account the path names', async () => {
    const { status, body } = await parseJsonResponse<{ data: typeof VIEW }>(
      await PATCH(request({ ledger_account: '1945' }), createMockRouteParams({ id: ACCOUNT })),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual(VIEW)
    expect(changeCashAccountLedgers).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      { accounts: [{ cash_account_id: ACCOUNT, ledger_account: '1945' }] },
      { dryRun: false },
    )
  })

  it('answers the preview on dry_run=true and the refusal code', async () => {
    changeCashAccountLedgers.mockResolvedValue({ ok: true, dryRun: true, preview: VIEW })
    const preview = await parseJsonResponse<{ data: typeof VIEW }>(
      await PATCH(request({ ledger_account: '1945' }, '?dry_run=true'), createMockRouteParams({ id: ACCOUNT })),
    )
    expect(preview.body.data).toEqual(VIEW)
    expect(changeCashAccountLedgers.mock.calls[0][2]).toEqual({ dryRun: true })

    changeCashAccountLedgers.mockResolvedValue({ ok: false, code: 'CASH_ACCOUNT_LEDGER_TAKEN' })
    const taken = await parseJsonResponse<ErrorBody>(
      await PATCH(request({ ledger_account: '1945' }), createMockRouteParams({ id: ACCOUNT })),
    )
    expect([taken.status, taken.body.error.code]).toEqual([409, 'CASH_ACCOUNT_LEDGER_TAKEN'])
  })
})
