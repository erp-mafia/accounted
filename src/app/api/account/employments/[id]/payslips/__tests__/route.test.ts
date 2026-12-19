/**
 * The employee's payslip doors: GET /api/account/employments/[id]/payslips
 * and GET .../[runId]/pdf. The employment is resolved from the signed-in user
 * id first, and a run id opens a PDF only when it is one of the payslips the
 * employer has sent this employee.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const service = { tag: 'service-client' }
const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => requireAuthMock(...args) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(() => service) }))
const resolveMock = vi.fn()
vi.mock('@/lib/salary/employee-logins', () => ({
  resolveEmploymentForUser: (...args: unknown[]) => resolveMock(...args),
}))
const listMock = vi.fn()
vi.mock('@/lib/salary/payslips/own-payslips', () => ({ listOwnPayslips: (...args: unknown[]) => listMock(...args) }))
const loadMock = vi.fn()
const prepareMock = vi.fn()
const renderMock = vi.fn()
vi.mock('@/lib/salary/payslips/load-payslip', () => ({
  loadPayslip: (...args: unknown[]) => loadMock(...args),
  preparePayslip: (...args: unknown[]) => prepareMock(...args),
  renderPayslipPdf: (...args: unknown[]) => renderMock(...args),
}))

import { GET } from '../route'
import { GET as GET_PDF } from '../[runId]/pdf/route'

const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const RUN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_RUN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const employment = { id: LOGIN_ID, companyId: 'company-1', employeeId: 'emp-1' }
const url = `/api/account/employments/${LOGIN_ID}/payslips`
const list = (id = LOGIN_ID) => GET(createMockRequest(url), { params: Promise.resolve({ id }) })
const pdf = (runId = RUN_ID, id = LOGIN_ID) =>
  GET_PDF(createMockRequest(`${url}/${runId}/pdf`), { params: Promise.resolve({ id, runId }) })
const own = { salary_run_id: RUN_ID, period_year: 2026, period_month: 11, payment_date: '2026-11-25', net_salary: 26000 }
const loaded = { ok: true, payslip: { run: { id: RUN_ID } } }

beforeEach(() => {
  vi.clearAllMocks()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'anna@example.se' }, supabase: {} })
  resolveMock.mockResolvedValue({ ok: true, data: employment })
  listMock.mockResolvedValue({ ok: true, data: [own] })
  loadMock.mockResolvedValue(loaded)
  prepareMock.mockResolvedValue({ ok: true, data: { net: 26000 }, fileName: 'lonespec_Anna_2026-11.pdf' })
  renderMock.mockResolvedValue(Buffer.from('%PDF-fake'))
})

describe('employee payslip doors', () => {
  it('return 401 without a session and resolve nothing', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await list()).status).toBe(401)
    expect((await pdf()).status).toBe(401)
    expect(resolveMock).not.toHaveBeenCalled()
  })

  it("answer 404 for another person's employment, or an id that is none, and read nothing", async () => {
    resolveMock.mockResolvedValue({ ok: true, data: null })
    for (const response of [await list(), await pdf(), await list('x'), await pdf(RUN_ID, 'x')]) {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)
      expect(status).toBe(404)
      expect(body.error.code).toBe('EMPLOYMENT_NOT_FOUND')
    }
    expect(listMock).not.toHaveBeenCalled()
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('list the payslips of the resolved employment, never cached', async () => {
    const response = await list()
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(await parseJsonResponse(response)).toEqual({ status: 200, body: { data: [own] } })
    expect(listMock).toHaveBeenCalledWith(service, employment)
  })

  it('give the employee copy as a PDF, through the render path of the mailed link', async () => {
    const response = await pdf()
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('application/pdf')
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    expect(response.headers.get('Content-Disposition')).toContain('lonespec_Anna_2026-11.pdf')
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('%PDF-fake')
    expect(loadMock).toHaveBeenCalledWith(service, { companyId: 'company-1', salaryRunId: RUN_ID, employeeId: 'emp-1' })
    expect(prepareMock).toHaveBeenCalledWith(service, loaded.payslip, { companyId: 'company-1', audience: 'employee', mayIssue: true })
  })

  it('answer 404 for a run whose payslip was not sent to this employee, and load nothing of it', async () => {
    for (const runId of [OTHER_RUN_ID, 'not-an-id']) {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await pdf(runId))
      expect(status).toBe(404)
      expect(body.error.code).toBe('EMPLOYEE_PAYSLIP_NOT_FOUND')
    }
    expect(loadMock).not.toHaveBeenCalled()
    expect(prepareMock).not.toHaveBeenCalled()
  })

  it('give one person at most 20 PDFs a minute, as the mailed link does, and the next person theirs', async () => {
    requireAuthMock.mockResolvedValue({ user: { id: 'user-many' }, supabase: {} })
    for (let i = 0; i < 20; i++) expect((await pdf()).status).toBe(200)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await pdf())
    expect(status).toBe(429)
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(renderMock).toHaveBeenCalledTimes(20)

    requireAuthMock.mockResolvedValue({ user: { id: 'user-next' }, supabase: {} })
    expect((await pdf()).status).toBe(200)
  })

  it('answer 500, and no PDF, when a read fails or the section switches cannot be read', async () => {
    listMock.mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' })
    expect((await list()).status).toBe(500)
    listMock.mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' })
    expect((await pdf()).status).toBe(500)
    loadMock.mockResolvedValueOnce({ ok: false, reason: 'db_error', error: { message: 'reset' } })
    expect((await pdf()).status).toBe(500)
    prepareMock.mockResolvedValueOnce({ ok: false, reason: 'sections_unavailable', error: { message: 'reset' } })
    expect((await pdf()).status).toBe(500)
    expect(renderMock).not.toHaveBeenCalled()
  })
})
