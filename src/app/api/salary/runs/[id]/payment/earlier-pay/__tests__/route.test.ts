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
const EMPLOYEE = '33333333-3333-4333-8333-333333333333'
const URL = `/api/salary/runs/${RUN}/payment/earlier-pay`
const params = { params: Promise.resolve({ id: RUN }) }
const get = () => GET(createMockRequest(URL), params)
const post = (body: unknown) => POST(createMockRequest(URL, { method: 'POST', body }), params)

type ErrorBody = { error: { code: string; message: string } }
const KNOWN = { asked: [{ employee_id: 'emp-1', left: null }], open: [], file_made_at: null }
const SEEN = '2026-10-26T08:00:00.123456+00:00'
const answersOf = (answer: Record<string, unknown>, file_made_at: unknown = null) => ({
  file_made_at,
  answers: [{ payments: [{ payment_order_id: ORDER, answered_at: null }], amount: 0, ...answer }],
})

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

  it('answers 400 without an answer, a payment or what the person saw, for an id that is none and for an amount that is no amount of money', async () => {
    const wrongPayments = [
      [], [ORDER], [{ answered_at: null }],
      ...['payment_order_id', 'employee_id'].flatMap((id) => [[{ [id]: 'o-1', answered_at: null }], [{ [id]: ORDER }], [{ [id]: ORDER, answered_at: 'yesterday' }]]),
    ]
    const wrongAmounts = [undefined, null, '100', -1, 0.001]
    const { answers } = answersOf({})
    const wrong = [{}, { answers }, { file_made_at: null }, { file_made_at: null, answers: [] }, { file_made_at: '2026-10-26', answers }]
    for (const body of [...wrong, ...wrongPayments.map((payments) => answersOf({ payments })), ...wrongAmounts.map((amount) => answersOf({ amount }))]) {
      expect((await post(body)).status).toBe(400)
    }
    expect(earlier.answer).not.toHaveBeenCalled()
  })

  it('refuses a person who may not write', async () => {
    write.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await post(answersOf({}))).status).toBe(403)
    expect(earlier.answer).not.toHaveBeenCalled()
  })

  it('takes the answers as the person\'s own, with what they saw to the microsecond', async () => {
    earlier.answer.mockResolvedValue({ ok: true, data: KNOWN })
    for (const [amount, answered_at, fileMadeAt, about = { payment_order_id: ORDER }] of [[0, null, null], [28000, SEEN, null], [12345.67, SEEN, SEEN], [30000, SEEN, null, { employee_id: EMPLOYEE }]] as const) {
      const payments = [{ ...about, answered_at }]
      expect(await parseJsonResponse(await post(answersOf({ payments, amount }, fileMadeAt)))).toMatchObject({ status: 200, body: { data: KNOWN } })
      expect(earlier.answer).toHaveBeenLastCalledWith(
        expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
        { salaryRunId: RUN, fileMadeAt, answers: [{ payments, amount }] },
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
