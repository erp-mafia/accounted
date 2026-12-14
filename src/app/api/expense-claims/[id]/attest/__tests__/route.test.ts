/**
 * Auth-wiring + contract tests for POST /api/expense-claims/:id/attest. The
 * rules are mocked (their own suite is
 * lib/supplier-invoices/__tests__/expense-claim-attest.test.ts); these pin the
 * 401, the 400 on a bad body, the 404, the refusal mapping and the happy path.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const CLAIM_1 = '4a2cb7a8-2b7a-505f-bcee-f48d10a6bada'

const { supabase, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

const decideMock = vi.fn()
vi.mock('@/lib/supplier-invoices/expense-claim-attest', () => ({
  decideExpenseClaimAttest: (...args: unknown[]) => decideMock(...args),
}))

import { POST } from '../route'

function attest(body: unknown, id = CLAIM_1) {
  return POST(createMockRequest(`/api/expense-claims/${id}/attest`, { method: 'POST', body }), { params: Promise.resolve({ id }) } as never)
}

const VIEW = { status: 'attested', can_approve: false, can_reject: false, blocked: false, approvals_needed: 0, rejection_comment: null }

describe('POST /api/expense-claims/:id/attest', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    decideMock.mockResolvedValue({ ok: true, data: { claim_id: CLAIM_1, decision: 'approved', attest: VIEW } })
  })

  it('returns 401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await attest({ decision: 'approved' })).status).toBe(401)
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 400 for a decision it does not know, and for a field it does not take', async () => {
    expect((await attest({ decision: 'maybe' })).status).toBe(400)
    expect((await attest({ decision: 'approved', amount: 1 })).status).toBe(400)
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is no uuid, and for a claim the company does not have', async () => {
    expect((await attest({ decision: 'approved' }, 'not-a-uuid')).status).toBe(404)
    expect(decideMock).not.toHaveBeenCalled()
    decideMock.mockResolvedValue({ ok: false, code: 'EXPENSE_CLAIM_NOT_FOUND' })
    expect((await attest({ decision: 'approved' })).status).toBe(404)
  })

  it('answers the rules\' refusals with their status', async () => {
    decideMock.mockResolvedValue({ ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_ALLOWED', details: { reason: 'registrant' } })
    expect((await attest({ decision: 'approved' })).status).toBe(403)
    decideMock.mockResolvedValue({ ok: false, code: 'EXPENSE_CLAIM_ATTEST_ALREADY_GIVEN' })
    expect((await attest({ decision: 'approved' })).status).toBe(409)
    decideMock.mockResolvedValue({ ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_REQUIRED' })
    expect((await attest({ decision: 'approved' })).status).toBe(409)
  })

  it('records the decision as the signed-in user, from the app, and answers where the attest stands', async () => {
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await attest({ decision: 'approved' }))
    expect(status).toBe(200)
    expect(body.data).toEqual({ claim_id: CLAIM_1, decision: 'approved', attest: VIEW })
    expect(decideMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), {
      claimId: CLAIM_1,
      decision: 'approved',
      comment: null,
      source: 'app',
    })
  })

  it('passes a Neka with its comment', async () => {
    await attest({ decision: 'rejected', comment: 'Kvittot saknas' })
    expect(decideMock).toHaveBeenCalledWith(expect.anything(), { claimId: CLAIM_1, decision: 'rejected', comment: 'Kvittot saknas', source: 'app' })
  })
})
