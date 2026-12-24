import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createMockRouteParams, parseJsonResponse } from '@/tests/helpers'

const { setAnswers } = vi.hoisted(() => ({ setAnswers: vi.fn() }))

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/salary/rd-month', async (original) => ({
  ...(await original<typeof import('@/lib/salary/rd-month')>()),
  setRdMonthAnswers: setAnswers,
}))

import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { PUT } from '../route'

const RUN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const BODY = { month: '2026-12', answers: [{ employee_id: EMPLOYEE_ID, answer: 'hours_met' }] }

const put = async (body: unknown, id = RUN_ID) =>
  parseJsonResponse<{ data?: unknown; error?: { code?: string } }>(
    await PUT(createMockRequest(`/api/salary/runs/${id}/rd-deduction`, { method: 'PUT', body: body as never }), createMockRouteParams({ id })),
  )

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase: {}, error: null } as never)
})

describe('PUT /api/salary/runs/[id]/rd-deduction', () => {
  it('answers 401 when signed out', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ user: null, supabase: {}, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) } as never)
    expect((await put(BODY)).status).toBe(401)
    expect(setAnswers).not.toHaveBeenCalled()
  })

  it('answers 400 for an unknown answer and 404 for an id that is none', async () => {
    expect((await put({ answers: [{ employee_id: EMPLOYEE_ID, answer: 'yes' }] })).status).toBe(400)
    expect((await put(BODY, 'nope')).status).toBe(404)
    expect(setAnswers).not.toHaveBeenCalled()
  })

  it("passes the service's refusal on", async () => {
    setAnswers.mockResolvedValue({ ok: false, code: 'SALARY_RUN_RD_MONTH_MOVED', details: { current_month: '2027-01' } })
    const { status, body } = await put(BODY)
    expect(status).toBe(409)
    expect(body.error?.code).toBe('SALARY_RUN_RD_MONTH_MOVED')
    setAnswers.mockResolvedValue({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    expect((await put(BODY)).status).toBe(404)
  })

  it('saves the answers as the signed-in user', async () => {
    const data = { salary_run_id: RUN_ID, month: '2026-12', answers: [], needs_calculation: true }
    setAnswers.mockResolvedValue({ ok: true, data })
    expect(await put(BODY)).toMatchObject({ status: 200, body: { data } })
    expect(setAnswers).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      userId: 'user-1',
      salaryRunId: RUN_ID,
      ...BODY,
    })
  })
})
