import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
  createServiceClient: () => mockSupabase,
}))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
const prepare = vi.hoisted(() => vi.fn())
vi.mock('@/lib/expenses/bank-payment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/expenses/bank-payment')>()),
  prepareExpensePayoutOrder: prepare,
}))

import { POST } from '../orders/expense-payout/route'

const ACCOUNT = '33333333-3333-4333-8333-333333333333'
const CLAIM_A = '11111111-1111-4111-8111-111111111111'
const CLAIM_B = '22222222-2222-4222-8222-222222222222'
const KEY = '7d1b1f56-9a4e-4c6c-8a35-2f0f3f7a1e11'
const none = { params: Promise.resolve({}) }
const post = (body: unknown) => createMockRequest('/api/payments/orders/expense-payout', { method: 'POST', body })

const BODY = {
  claim_ids: [CLAIM_A, CLAIM_B],
  cash_account_id: ACCOUNT,
  execution_date: '2026-10-19',
  message: 'Utlägg oktober',
  idempotency_key: KEY,
}

type ErrorBody = { error: { code: string; message: string } }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
})

describe('POST /api/payments/orders/expense-payout', () => {
  it('answers 401 without a session', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const response = await POST(post(BODY), none)
    expect(response.status).toBe(401)
    expect(prepare).not.toHaveBeenCalled()
  })

  it('answers 400 for no claims, a claim id that is no uuid, too many claims, a missing account or a missing key', async () => {
    const { cash_account_id: _account, ...withoutAccount } = BODY
    const { idempotency_key: _key, ...withoutKey } = BODY
    for (const body of [
      { ...BODY, claim_ids: [] },
      { ...BODY, claim_ids: ['c-a'] },
      { ...BODY, claim_ids: Array.from({ length: 101 }, () => CLAIM_A) },
      withoutAccount,
      withoutKey,
      { ...BODY, execution_date: '19/10/2026' },
    ]) {
      const response = await POST(post(body), none)
      expect(response.status).toBe(400)
    }
    expect(prepare).not.toHaveBeenCalled()
  })

  it('creates the draft and answers 201 with it; no amount or payee is taken from the request', async () => {
    const data = { order: { id: 'order-1', purpose: 'expense_payout', payee_check: 'unchecked' }, warnings: [] }
    prepare.mockResolvedValue({ ok: true, data })

    const { status, body } = await parseJsonResponse<{ data: typeof data }>(
      await POST(post({ ...BODY, amount: 1, payee: { clearing: '5000', account: '1' } }), none),
    )

    expect(status).toBe(201)
    expect(body.data).toEqual(data)
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), {
      claimIds: [CLAIM_A, CLAIM_B],
      cashAccountId: ACCOUNT,
      executionDate: '2026-10-19',
      message: 'Utlägg oktober',
      idempotencyKey: KEY,
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    })
  })

  it('answers a refusal in Swedish with its code and status', async () => {
    prepare.mockResolvedValue({ ok: false, code: 'EXPENSE_BANK_PAYMENT_ATTEST_POLICY' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post(BODY), none))
    expect(status).toBe(403)
    expect(body.error.code).toBe('EXPENSE_BANK_PAYMENT_ATTEST_POLICY')
    expect(body.error.message).toContain('attesterar leverantörsfakturor')
  })

  it('answers 404 for claims the company does not have', async () => {
    prepare.mockResolvedValue({ ok: false, code: 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post(BODY), none))
    expect(status).toBe(404)
    expect(body.error.code).toBe('EXPENSE_PAYOUT_CLAIMS_NOT_FOUND')
  })

  it('answers claims already in a bank payment as a conflict', async () => {
    prepare.mockResolvedValue({ ok: false, code: 'EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT', details: { claim_id: CLAIM_A } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post(BODY), none))
    expect(status).toBe(409)
    expect(body.error.code).toBe('EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT')
  })
})
