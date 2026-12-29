/**
 * Contract tests for linking utlägg to a verifikat already booked:
 * /api/expense-claims/payouts/link (GET candidates, POST link) and
 * /api/expense-claims/payouts/[id]/unlink. The rules are SQL
 * (tests/pg/expense-payout-link.pg.test.ts); this pins auth, validation, what
 * the RPCs are asked and code → status mapping.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { GET, POST } from '../route'
import { POST as unlinkRoute } from '../../[id]/unlink/route'

const URL = '/api/expense-claims/payouts/link'
const CLAIM = '5a0a4c86-0000-4000-8000-000000000001'
const ENTRY = '4d2a4c86-0000-4000-8000-000000000002'
const BATCH = 'e1f04c86-0000-4000-8000-000000000003'

const candidates = (claimIds: string) => GET(createMockRequest(URL, { searchParams: { claim_ids: claimIds } }), {} as never)
const link = (body: unknown) => POST(createMockRequest(URL, { method: 'POST', body }), {} as never)
const unlink = (id = BATCH) => unlinkRoute(createMockRequest(`/api/expense-claims/payouts/${id}/unlink`, { method: 'POST' }), createMockRouteParams({ id }))

type Body = { data: Record<string, unknown>; error: { code: string; details?: Record<string, unknown> } }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  requireWriteMock.mockResolvedValue({ ok: true })
})

it('answers 401 when signed out, and 403 to a viewer who links or unlinks', async () => {
  requireWriteMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) })
  expect((await link({ claim_ids: [CLAIM], journal_entry_id: ENTRY })).status).toBe(403)
  expect((await unlink()).status).toBe(403)

  requireAuthMock.mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
  expect((await candidates(CLAIM)).status).toBe(401)
  expect((await link({ claim_ids: [CLAIM], journal_entry_id: ENTRY })).status).toBe(401)
  expect((await unlink()).status).toBe(401)
  expect(supabase.rpc).not.toHaveBeenCalled()
})

describe('GET /api/expense-claims/payouts/link', () => {
  it('lists the verifikat for the picked claims', async () => {
    enqueue({ data: [{ journal_entry_id: ENTRY, entry_date: '2026-05-31', voucher_series: 'A', voucher_number: 12, description: null, debited_sek: '900.50', total_count: 4 }] })
    const { status, body } = await parseJsonResponse<Body>(await candidates(`${CLAIM},${BATCH}`))
    expect(status).toBe(200)
    expect(body.data).toEqual({
      candidates: [{ journal_entry_id: ENTRY, entry_date: '2026-05-31', voucher_series: 'A', voucher_number: 12, description: null, debited_sek: 900.5 }],
      more: 3,
    })
    expect(supabase.rpc).toHaveBeenCalledWith('expense_payout_link_candidates', {
      p_company_id: 'company-1',
      p_claim_ids: [CLAIM, BATCH],
    })
  })

  it.each(['', 'not-a-uuid', `${CLAIM},`])('answers 400 to claim_ids "%s"', async (claimIds) => {
    expect((await candidates(claimIds)).status).toBe(400)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('is an error, not an empty list, when the read fails', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    expect((await candidates(CLAIM)).status).toBe(500)
  })
})

describe('POST /api/expense-claims/payouts/link', () => {
  it('links and answers the verifikat (201)', async () => {
    enqueue({ data: { ok: true, batch_id: BATCH, journal_entry_id: ENTRY, voucher_series: 'A', voucher_number: 12, entry_date: '2026-05-31', description: 'Återbetalning', claimant_name: 'Ägare', total_sek: '600.00', claim_count: 1 } })
    const { status, body } = await parseJsonResponse<Body>(await link({ claim_ids: [CLAIM], journal_entry_id: ENTRY }))
    expect(status).toBe(201)
    expect(body.data).toMatchObject({ batch_id: BATCH, journal_entry_id: ENTRY, total_sek: 600 })
    expect(body.data).not.toHaveProperty('ok')
    expect(supabase.rpc).toHaveBeenCalledWith('link_expense_claims_to_verifikat', {
      p_company_id: 'company-1',
      p_claim_ids: [CLAIM],
      p_journal_entry_id: ENTRY,
      p_user_id: 'user-1',
    })
  })

  it.each([{}, { claim_ids: [], journal_entry_id: ENTRY }, { claim_ids: [CLAIM] }, { claim_ids: [CLAIM], journal_entry_id: 'x' }])(
    'answers 400 to %j',
    async (body) => {
      expect((await link(body)).status).toBe(400)
      expect(supabase.rpc).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['CLAIMS_NOT_FOUND', 404, 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND'],
    ['ALREADY_PAID', 409, 'EXPENSE_PAYOUT_ALREADY_PAID'],
    ['MIXED_CLAIMANTS', 400, 'EXPENSE_PAYOUT_MIXED_CLAIMANTS'],
    ['ON_PAYSLIP', 409, 'EXPENSE_PAYOUT_ON_PAYSLIP'],
    ['IN_BANK_PAYMENT', 409, 'EXPENSE_PAYOUT_IN_BANK_PAYMENT'],
    ['ENTRY_NOT_FOUND', 404, 'EXPENSE_PAYOUT_LINK_VOUCHER_NOT_FOUND'],
    ['ENTRY_NOT_ELIGIBLE', 409, 'EXPENSE_PAYOUT_LINK_VOUCHER_NOT_ELIGIBLE'],
    ['ENTRY_TOO_SMALL', 409, 'EXPENSE_PAYOUT_LINK_VOUCHER_TOO_SMALL'],
    ['FORBIDDEN', 403, 'FORBIDDEN'],
    ['SOMETHING_NEW', 500, 'EXPENSE_PAYOUT_LINK_FAILED'],
  ])('maps %s to %d %s', async (rpcCode, expected, code) => {
    enqueue({ data: { ok: false, code: rpcCode, details: { journal_entry_id: ENTRY } } })
    const { status, body } = await parseJsonResponse<Body>(await link({ claim_ids: [CLAIM], journal_entry_id: ENTRY }))
    expect(status).toBe(expected)
    expect(body.error.code).toBe(code)
  })
})

describe('POST /api/expense-claims/payouts/[id]/unlink', () => {
  it('takes the link back', async () => {
    enqueue({ data: 2 })
    const { status, body } = await parseJsonResponse<Body>(await unlink())
    expect(status).toBe(200)
    expect(body.data).toEqual({ batch_id: BATCH, claim_count: 2 })
    expect(supabase.rpc).toHaveBeenCalledWith('release_expense_payout_links', { p_company_id: 'company-1', p_batch_ids: [BATCH] })
  })

  it('answers 404 for a payout that is no link, and for an id that is none', async () => {
    expect((await unlink('nope')).status).toBe(404)
    expect(supabase.rpc).not.toHaveBeenCalled()

    enqueue({ data: 0 })
    const { status, body } = await parseJsonResponse<Body>(await unlink())
    expect(status).toBe(404)
    expect(body.error.code).toBe('EXPENSE_PAYOUT_LINK_NOT_FOUND')
  })

  it('answers a failure when the database does, never a success', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    const { status, body } = await parseJsonResponse<Body>(await unlink())
    expect(status).toBe(500)
    expect(body.data).toBeUndefined()
  })
})
