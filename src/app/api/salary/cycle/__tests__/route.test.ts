import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve(mockSupabase) }))
vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const mockLoad = vi.fn()
vi.mock('@/lib/salary/payroll-cycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/payroll-cycle')>()),
  loadPayrollCycle: (...a: unknown[]) => mockLoad(...a),
}))

import { GET } from '../route'
import { salaryCycleGet } from '@/lib/operations/salary-cycle'

const CYCLE = {
  period: { period_year: 2026, period_month: 12 },
  payment_date: '2026-12-23',
  run: { salary_run_id: '7e2a0000-0000-4000-8000-000000000001', status: 'booked', calculation: 'current', salaries_not_paid_out: 1 },
  steps: [],
  next_step: 'agi',
  waiting: { absence_requests: 0, worked_hours_reports: 0, pay_input_reports: 0, employees_with_login: 0 },
  auto_run_date: null,
}

function get() {
  return GET(createMockRequest('/api/salary/cycle'), { params: Promise.resolve({}) })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'a@b.se' } } })
  mockLoad.mockResolvedValue(CYCLE)
})

describe('GET /api/salary/cycle', () => {
  it('returns 401 for unauthenticated requests', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await parseJsonResponse(await get())).status).toBe(401)
  })

  it("answers the company's cycle, read on the member's session", async () => {
    const { status, body } = await parseJsonResponse<{ data: typeof CYCLE }>(await get())
    expect(status).toBe(200)
    expect(body.data).toEqual(CYCLE)
    expect(mockLoad).toHaveBeenCalledWith(mockSupabase, 'company-1')
  })

  it('answers 500 with the registry code when the read fails, never the database text', async () => {
    mockLoad.mockRejectedValue(new Error('relation does not exist'))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await get())
    expect(status).toBe(500)
    expect(JSON.stringify(body)).not.toContain('relation does not exist')
  })
})

describe('salary.cycle.get', () => {
  it('answers the same cycle, in its output schema', async () => {
    const outcome = await salaryCycleGet.run({ supabase: mockSupabase as never, companyId: 'company-1', userId: 'user-1', log: {} as never }, {}, { dryRun: false })
    expect(outcome).toEqual({ ok: true, data: CYCLE })
    expect(salaryCycleGet.output.parse(CYCLE)).toEqual(CYCLE)
  })
})
