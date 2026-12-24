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
const KNOWN = { asked: [{ employee_id: 'emp-1', left: null }], open: [], file_made_on: null }
const answersOf = (answer: Record<string, unknown>) => ({ answers: [{ payment_order_ids: [ORDER], amount: 0, was: null, ...answer }] })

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
    expect((await post(answersOf({}))).status).toBe(401)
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

  it('answers 400 without an answer or a payment, for an id that is none and for an amount that is no amount of money', async () => {
    const wrong = [{ payment_order_ids: [] }, { payment_order_ids: ['o-1'] }, { amount: undefined }, { amount: null }, { amount: '100' }, { amount: -1 }, { amount: 0.001 }, { was: undefined }]
    for (const body of [{}, { answers: [] }, ...wrong.map(answersOf)]) {
      expect((await post(body)).status).toBe(400)
    }
    expect(earlier.answer).not.toHaveBeenCalled()
  })

  it('refuses a person who may not write', async () => {
    write.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await post(answersOf({}))).status).toBe(403)
    expect(earlier.answer).not.toHaveBeenCalled()
  })

  it('takes the answers as the person\'s own', async () => {
    earlier.answer.mockResolvedValue({ ok: true, data: KNOWN })
    for (const [amount, was] of [[0, null], [28000, 0], [12345.67, 28000]]) {
      expect(await parseJsonResponse(await post(answersOf({ amount, was })))).toMatchObject({ status: 200, body: { data: KNOWN } })
      expect(earlier.answer).toHaveBeenLastCalledWith(
        expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
        { salaryRunId: RUN, answers: [{ paymentOrderIds: [ORDER], amount, was }] },
      )
    }
  })

  it('answers a refusal with the service\'s own sentence', async () => {
    earlier.answer.mockResolvedValue({ ok: false, code: 'CONFLICT', messageSv: 'Uppgifterna har ändrats.', messageEn: 'It has changed.' })
    expect(await parseJsonResponse<ErrorBody>(await post(answersOf({})))).toMatchObject({
      status: 409,
      body: { error: { code: 'CONFLICT', message: 'Uppgifterna har ändrats.' } },
    })
    earlier.answer.mockResolvedValue({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    expect((await post(answersOf({}))).status).toBe(404)
  })
})
