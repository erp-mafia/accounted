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
vi.mock('@/lib/payments/orders/prepare-manual', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/orders/prepare-manual')>()),
  prepareManualPaymentOrder: prepare,
}))

import { getErrorMessage } from '@/lib/errors/get-error-message'
import { plusgiroAccountRequiredEn, plusgiroAccountRequiredSv } from '@/lib/payments/nordea-giro'
import { POST } from '../orders/manual/route'

const ACCOUNT = '33333333-3333-4333-8333-333333333333'
const KEY = '7d1b1f56-9a4e-4c6c-8a35-2f0f3f7a1e11'
const none = { params: Promise.resolve({}) }
const post = (body: unknown) => createMockRequest('/api/payments/orders/manual', { method: 'POST', body })

const BODY = {
  cash_account_id: ACCOUNT,
  amount: 25000,
  execution_date: '2026-10-19',
  payee: { type: 'bank_account', clearing: '5000', account: '1234567', name: 'Anna Andersson' },
  message: 'Amortering lån',
  counter_account: '2393',
  idempotency_key: KEY,
}

type ErrorBody = { error: { code: string; message: string } }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
})

describe('POST /api/payments/orders/manual', () => {
  it('answers 401 without a session', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const response = await POST(post(BODY), none)
    expect(response.status).toBe(401)
    expect(prepare).not.toHaveBeenCalled()
  })

  it('answers 400 for a missing payee, an amount of zero, an IBAN payee, a counter account that is no account number or a missing key', async () => {
    const { payee: _payee, ...withoutPayee } = BODY
    for (const body of [
      withoutPayee,
      { ...BODY, amount: 0 },
      { ...BODY, payee: { ...BODY.payee, type: 'iban' } },
      { ...BODY, payee: { ...BODY.payee, name: ' ' } },
      { ...BODY, counter_account: '23a3' },
      { ...BODY, message: '' },
      { ...BODY, idempotency_key: 'not-a-uuid' },
    ]) {
      const response = await POST(post(body), none)
      expect(response.status).toBe(400)
    }
    expect(prepare).not.toHaveBeenCalled()
  })

  it('creates the draft and answers 201 with it', async () => {
    const data = { order: { id: 'order-1', purpose: 'manual', payee_check: 'new' }, warnings: [] }
    prepare.mockResolvedValue({ ok: true, data })

    const { status, body } = await parseJsonResponse<{ data: typeof data }>(await POST(post(BODY), none))

    expect(status).toBe(201)
    expect(body.data).toEqual(data)
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), {
      cashAccountId: ACCOUNT,
      amount: 25000,
      executionDate: '2026-10-19',
      payee: BODY.payee,
      message: 'Amortering lån',
      counterAccount: '2393',
      idempotencyKey: KEY,
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    })
  })

  it('answers a refusal in Swedish with its code', async () => {
    prepare.mockResolvedValue({ ok: false, code: 'MANUAL_PAYMENT_COUNTER_ACCOUNT_INVALID', details: { counter_account: '2393', reason: 'not_in_chart' } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post(BODY), none))
    expect(status).toBe(400)
    expect(body.error.code).toBe('MANUAL_PAYMENT_COUNTER_ACCOUNT_INVALID')
    expect(body.error.message).toContain('Motkontot går inte att använda')
  })

  it('names the account Nordea takes the payment from, in the language of the screen', async () => {
    const refusal = {
      ok: false,
      code: 'PAYMENT_ORDERS_PLUSGIRO_ACCOUNT_REQUIRED',
      messageSv: plusgiroAccountRequiredSv('Plusgirokonto (1920)'),
      messageEn: plusgiroAccountRequiredEn('Plusgirokonto (1920)'),
      details: { suggested_cash_account_id: 'plusgiro' },
    }
    prepare.mockResolvedValue(refusal)
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post({ ...BODY, payee: { type: 'bankgiro', number: '5050-1055', name: 'Långivaren AB' } }), none))
    expect(status).toBe(400)
    expect(body.error).toMatchObject({ code: refusal.code, details: refusal.details })
    // What the dialog shows of it: the sentence that names the account, not the code's general one.
    expect(getErrorMessage(body, { locale: 'sv' })).toBe(refusal.messageSv)
    expect(getErrorMessage(body, { locale: 'en' })).toBe(refusal.messageEn)
  })

  it('answers an account the company does not have, or cannot pay from, as not payable', async () => {
    prepare.mockResolvedValue({ ok: false, code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE', details: { reason: 'not_found' } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await POST(post(BODY), none))
    expect(status).toBe(400)
    expect(body.error.code).toBe('PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE')
  })
})
