import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mockSupabase) }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))

const svc = vi.hoisted(() => ({ loadRunReview: vi.fn(), setPayslipCheck: vi.fn() }))
vi.mock('@/lib/salary/run-review', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/run-review')>()),
  loadRunReview: svc.loadRunReview,
  setPayslipCheck: svc.setPayslipCheck,
}))

import { requireWritePermission } from '@/lib/auth/require-write'
import { GET } from '../route'
import { POST } from '../../employees/[employeeId]/check/route'
import { salaryRunsReviewGet } from '@/lib/operations/salary-run-review'

const RUN = '7e2a0000-0000-4000-8000-000000000001'
const EMPLOYEE = 'a8f10000-0000-4000-8000-000000000002'
const REVIEW = {
  salary_run_id: RUN,
  status: 'review',
  previous_run: null,
  employees: [],
  checked: 0,
  total: 0,
  blocking: 0,
  warnings: 0,
}

const get = (id = RUN) => GET(createMockRequest(`/api/salary/runs/${id}/kontroll`), { params: Promise.resolve({ id }) })
const post = (body: unknown, id = RUN, employeeId = EMPLOYEE) =>
  POST(createMockRequest(`/api/salary/runs/${id}/employees/${employeeId}/check`, { method: 'POST', body }), {
    params: Promise.resolve({ id, employeeId }),
  })

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'a@b.se' } } })
  svc.loadRunReview.mockResolvedValue(REVIEW)
  svc.setPayslipCheck.mockResolvedValue({ ok: true, data: { checked: true, checked_net: 25110 } })
})

describe('GET /api/salary/runs/[id]/kontroll', () => {
  it('returns 401 for unauthenticated requests', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await parseJsonResponse(await get())).status).toBe(401)
  })

  it('answers 404 for a malformed id or a run the company does not have', async () => {
    expect((await parseJsonResponse(await get('nope'))).status).toBe(404)
    svc.loadRunReview.mockResolvedValue(null)
    expect((await parseJsonResponse(await get())).status).toBe(404)
  })

  it("answers the run's review", async () => {
    const { status, body } = await parseJsonResponse<{ data: typeof REVIEW }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual(REVIEW)
    expect(svc.loadRunReview).toHaveBeenCalledWith(mockSupabase, 'company-1', RUN)
  })
})

describe('POST /api/salary/runs/[id]/employees/[employeeId]/check', () => {
  it('returns 401 for unauthenticated requests and 403 for a reader', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await parseJsonResponse(await post({ checked: true }))).status).toBe(401)
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'a@b.se' } } })
    vi.mocked(requireWritePermission).mockResolvedValueOnce({ ok: false, response: Response.json({ error: 'Läsbehörighet' }, { status: 403 }) } as never)
    expect((await parseJsonResponse(await post({ checked: true }))).status).toBe(403)
    expect(svc.setPayslipCheck).not.toHaveBeenCalled()
  })

  it('returns 400 without a checked flag', async () => {
    expect((await parseJsonResponse(await post({}))).status).toBe(400)
  })

  it('marks the payslip checked as the caller', async () => {
    const { status, body } = await parseJsonResponse<{ data: { checked: boolean } }>(await post({ checked: true }))
    expect(status).toBe(200)
    expect(body.data.checked).toBe(true)
    expect(svc.setPayslipCheck).toHaveBeenCalledWith(mockSupabase, { companyId: 'company-1', userId: 'user-1', runId: RUN, employeeId: EMPLOYEE, checked: true })
  })

  it('refuses a run past approval with its status', async () => {
    svc.setPayslipCheck.mockResolvedValue({ ok: false, code: 'SALARY_PAYSLIP_CHECK_NOT_REVIEWABLE', details: { current_status: 'approved' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post({ checked: true }))
    expect(status).toBe(409)
    expect(JSON.stringify(body)).toContain('SALARY_PAYSLIP_CHECK_NOT_REVIEWABLE')
  })
})

describe('salary-runs.review.get', () => {
  it('answers the review, and 404 for a run the company does not have', async () => {
    const ctx = { supabase: mockSupabase as never, companyId: 'company-1', userId: 'user-1', log: {} as never }
    expect(await salaryRunsReviewGet.run(ctx, { salary_run_id: RUN }, { dryRun: false })).toEqual({ ok: true, data: REVIEW })
    expect(salaryRunsReviewGet.output.safeParse(REVIEW).success).toBe(true)
    svc.loadRunReview.mockResolvedValue(null)
    expect(await salaryRunsReviewGet.run(ctx, { salary_run_id: RUN }, { dryRun: false })).toMatchObject({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
  })
})
