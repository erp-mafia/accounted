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
const write = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: write }))
const earlier = vi.hoisted(() => ({ read: vi.fn(), answer: vi.fn() }))
vi.mock('@/lib/salary/payment/earlier-pay', () => ({ readEarlierPay: earlier.read, answerEarlierPay: earlier.answer }))

import { GET, POST } from '../route'

const RUN = '11111111-1111-4111-8111-111111111111'
const ORDER = '22222222-2222-4222-8222-222222222222'
const URL = `/api/salary/runs/${RUN}/payment/earlier-pay`
const params = { params: Promise.resolve({ id: RUN }) }
const get = () => GET(createMockRequest(URL), params)
const post = (body: unknown) => POST(createMockRequest(URL, { method: 'POST', body }), params)

type ErrorBody = { error: { code: string; message: string } }
const KNOWN = { ended: [{ payment_order_id: ORDER, answer: null }], open: [], to_pay: [] }

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  write.mockResolvedValue({ ok: true })
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.se' } } })
})

describe('/api/salary/runs/[id]/payment/earlier-pay', () => {
  it('answers 401 without a session', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await get()).status).toBe(401)
    expect((await post({ payment_order_ids: [ORDER], paid: true })).status).toBe(401)
    expect(earlier.read).not.toHaveBeenCalled()
    expect(earlier.answer).not.toHaveBeenCalled()
  })

  it('reads what is known, and answers 404 for a run the company does not have', async () => {
    earlier.read.mockResolvedValueOnce(KNOWN)
    expect(await parseJsonResponse(await get())).toMatchObject({ status: 200, body: { data: KNOWN } })
    expect(earlier.read).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1' }), RUN)

    earlier.read.mockResolvedValueOnce(null)
    expect(await parseJsonResponse<ErrorBody>(await get())).toMatchObject({ status: 404, body: { error: { code: 'SALARY_RUN_NOT_FOUND' } } })
  })

  it('answers 400 without a payment, for an id that is none and for an answer that is no yes or no', async () => {
    for (const body of [{}, { payment_order_ids: [], paid: true }, { payment_order_ids: ['o-1'], paid: true }, { payment_order_ids: [ORDER] }, { payment_order_ids: [ORDER], paid: 'yes' }]) {
      expect((await post(body)).status).toBe(400)
    }
    expect(earlier.answer).not.toHaveBeenCalled()
  })

  it('refuses a person who may not write', async () => {
    write.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await post({ payment_order_ids: [ORDER], paid: true })).status).toBe(403)
    expect(earlier.answer).not.toHaveBeenCalled()
  })

  it('takes the answer as the person\'s own', async () => {
    earlier.answer.mockResolvedValue({ ok: true, data: KNOWN })
    for (const [paid, answer] of [[true, 'paid_elsewhere'], [false, 'not_paid']] as const) {
      expect(await parseJsonResponse(await post({ payment_order_ids: [ORDER], paid }))).toMatchObject({ status: 200, body: { data: KNOWN } })
      expect(earlier.answer).toHaveBeenLastCalledWith(
        expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
        { salaryRunId: RUN, paymentOrderIds: [ORDER], answer },
      )
    }
  })

  it('answers a refusal with the service\'s own sentence', async () => {
    earlier.answer.mockResolvedValue({ ok: false, code: 'SALARY_RUN_EARLIER_PAY_IN_PAYMENT', messageSv: 'Rättelsen har redan en betalning till Anna Berg.', messageEn: 'The correction already has a payment to Anna Berg.' })
    expect(await parseJsonResponse<ErrorBody>(await post({ payment_order_ids: [ORDER], paid: true }))).toMatchObject({
      status: 409,
      body: { error: { code: 'SALARY_RUN_EARLIER_PAY_IN_PAYMENT', message: 'Rättelsen har redan en betalning till Anna Berg.' } },
    })
    earlier.answer.mockResolvedValue({ ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' })
    expect((await post({ payment_order_ids: [ORDER], paid: true })).status).toBe(404)
  })
})
