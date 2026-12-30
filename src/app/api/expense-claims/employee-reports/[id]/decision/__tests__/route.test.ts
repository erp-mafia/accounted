/**
 * POST /api/expense-claims/employee-reports/[id]/decision through the real
 * withRouteContext: 401, 403 for a viewer, 400 for a body that is no
 * decision or an approval without its booking input, 404 for an id that is
 * none and for a report outside the company, a registration refusal passed
 * on as it is, and the decision made as the signed-in member.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'

// What the route leaves to run once it has answered (after): kept, so a test runs it by hand.
const afterMock = vi.hoisted(() => vi.fn())
vi.mock('next/server', async (load) => ({ ...(await load<typeof import('next/server')>()), after: afterMock }))
const mailClient = { tag: 'mail-client' }
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn(() => mailClient),
}))
const noticeMock = vi.fn()
const sendMailMock = vi.fn()
vi.mock('@/lib/email/send-employee-expense-decision', () => ({
  sendEmployeeExpenseDecisionMail: (...args: unknown[]) => sendMailMock(...args),
}))
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, reset } = createQueuedMockSupabase()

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
const service = { tag: 'service-client' }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabase),
  createServiceClient: vi.fn(() => service),
}))
const decideMock = vi.fn()
const fileMock = vi.fn()
vi.mock('@/lib/operations/company-card-receipt', () => ({
  fileCompanyCardReceipt: (...args: unknown[]) => fileMock(...args),
}))
const bankMatchMock = vi.fn()
vi.mock('@/lib/operations/inbox-bank-match', () => ({
  proposeBankMatchForInboxItem: (...args: unknown[]) => bankMatchMock(...args),
}))
vi.mock('@/lib/expenses/employee-expense-reports', () => ({
  decideEmployeeExpenseReport: (...args: unknown[]) => decideMock(...args),
  employeeExpenseDecisionNotice: (...args: unknown[]) => noticeMock(...args),
}))

import { POST } from '../route'

const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const CLAIM_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const params = { params: Promise.resolve({ id: REPORT_ID }) } as never
const post = (body: unknown, id = REPORT_ID) =>
  createMockRequest(`/api/expense-claims/employee-reports/${id}/decision`, { method: 'POST', body })
const approval = {
  decision: 'approve',
  description: 'Tågbiljett',
  expense_date: '2026-12-07',
  amount: 349.5,
  vat_amount: 19.78,
  expense_account: '5800',
}

describe('POST /api/expense-claims/employee-reports/[id]/decision', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase })
    requireWriteMock.mockResolvedValue({ ok: true })
  })

  it('returns 401 without a session', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await POST(post(approval), params)).status).toBe(401)
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 403 for a viewer and decides nothing', async () => {
    requireWriteMock.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    })
    expect((await POST(post(approval), params)).status).toBe(403)
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 400 without a decision, and for an approval without its booking input or with an account that books no cost', async () => {
    const { expense_account: _account, ...withoutAccount } = approval
    const { amount: _amount, ...withoutAmount } = approval
    for (const bad of [
      { decision: 'maybe' },
      {},
      { decision: 'approve' },
      withoutAccount,
      withoutAmount,
      { ...approval, expense_account: '1930' },
      { ...approval, amount: 0 },
      { ...approval, expense_date: '2026-02-30' },
      { ...approval, reverse_charge: 'somewhere' },
      { decision: 'reject', note: 'x'.repeat(501) },
    ]) {
      expect((await POST(post(bad), params)).status).toBe(400)
    }
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 404 for an id that is not an id, before anything is read', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(post(approval, 'new'), { params: Promise.resolve({ id: 'new' }) } as never),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('EMPLOYEE_EXPENSE_REPORT_NOT_FOUND')
    expect(decideMock).not.toHaveBeenCalled()
  })

  it('returns 404 for a report outside the company', async () => {
    decideMock.mockResolvedValue({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_NOT_FOUND' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(
      await POST(post({ decision: 'reject' }), params),
    )
    expect(status).toBe(404)
    expect(body.error.code).toBe('EMPLOYEE_EXPENSE_REPORT_NOT_FOUND')
  })

  it("answers 403 for the reader's own report and 409 while a colleague is approving it", async () => {
    decideMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_OWN' })
    expect((await POST(post(approval), params)).status).toBe(403)
    decideMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await POST(post(approval), params))
    expect(status).toBe(409)
    expect(body.error.code).toBe('EMPLOYEE_EXPENSE_REPORT_IN_PROGRESS')
  })

  it('passes on a refusal of the registration with its own code and details: the report still waits', async () => {
    decideMock.mockResolvedValue({
      ok: false,
      code: 'PERIOD_LOCKED',
      details: { date: '2026-12-07', reason: 'lock_date', fiscal_period_id: null },
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string; details?: Record<string, unknown> } }>(
      await POST(post(approval), params),
    )
    expect(status).toBeGreaterThanOrEqual(400)
    expect(status).toBeLessThan(500)
    expect(body.error.code).toBe('PERIOD_LOCKED')
    expect(body.error.details).toMatchObject({ date: '2026-12-07' })
  })

  it('approves as the signed-in member: the claim on their session, the decision on the service client', async () => {
    decideMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'approved', expense_claim_id: CLAIM_ID } })
    const { status, body } = await parseJsonResponse<{ data: { status: string; expense_claim_id: string } }>(
      // Who the claim is for and its receipt are not read from the request: the schema drops them.
      await POST(post({ ...approval, note: ' Ok ', employee_id: REPORT_ID, document_id: REPORT_ID, claimant_name: 'Annan' }), params),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: REPORT_ID, status: 'approved', expense_claim_id: CLAIM_ID })
    expect(decideMock).toHaveBeenCalledTimes(1)
    const [ctx, client, args] = decideMock.mock.calls[0] as [Record<string, unknown>, unknown, { reportId: string; decision: Record<string, unknown> }]
    expect(ctx).toMatchObject({ supabase, companyId: 'company-1', userId: 'user-1' })
    expect(client).toBe(service)
    expect(args.reportId).toBe(REPORT_ID)
    expect(args.decision).toEqual({ ...approval, note: 'Ok' })
  })

  it('says what the approver should know about the claim, beside the approval', async () => {
    decideMock.mockResolvedValue({
      ok: true,
      data: { id: REPORT_ID, status: 'approved', expense_claim_id: CLAIM_ID },
      warnings: [{ code: 'PERSONBIL_VAT_ABOVE_HALF', message_sv: 'Högst hälften', message_en: 'At most half' }],
    })
    const { status, body } = await parseJsonResponse<{ warnings: unknown }>(await POST(post(approval), params))
    expect(status).toBe(200)
    expect(body.warnings).toEqual([{ code: 'PERSONBIL_VAT_ABOVE_HALF', message: 'Högst hälften', message_en: 'At most half' }])
  })

  it('rejects with an optional note', async () => {
    decideMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'rejected', expense_claim_id: null } })
    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(
      await POST(post({ decision: 'reject', note: 'Privat inköp' }), params),
    )
    expect(status).toBe(200)
    expect(body.data.status).toBe('rejected')
    expect((decideMock.mock.calls[0] as [unknown, unknown, { decision: unknown }])[2].decision).toEqual({
      decision: 'reject',
      note: 'Privat inköp',
    })
  })

  describe('telling the employee', () => {
    const told = { to: 'anna@example.se', companyName: 'Bolaget AB', decision: 'approved', what: 'Taxi Stockholm', amount: 459, note: null }

    it('mails the employee once the decision has answered, when this request made it', async () => {
      decideMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'approved', expense_claim_id: CLAIM_ID, decided_now: true } })
      noticeMock.mockResolvedValue(told)
      expect((await POST(post(approval), params)).status).toBe(200)
      // Nothing is read or sent before the answer.
      expect(noticeMock).not.toHaveBeenCalled()
      expect(afterMock).toHaveBeenCalledTimes(1)
      await (afterMock.mock.calls[0][0] as () => Promise<void>)()
      // On a client of its own, for this company and this report.
      expect(noticeMock).toHaveBeenCalledWith(mailClient, 'company-1', REPORT_ID)
      expect(sendMailMock).toHaveBeenCalledTimes(1)
      expect(sendMailMock.mock.calls[0][0]).toMatchObject({ companyId: 'company-1', ...told })
    })

    it('mails nothing for a repeat that finds the report approved already, or for a refusal', async () => {
      decideMock.mockResolvedValueOnce({ ok: true, data: { id: REPORT_ID, status: 'approved', expense_claim_id: CLAIM_ID } })
      expect((await POST(post(approval), params)).status).toBe(200)
      decideMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
      expect((await POST(post({ decision: 'reject' }), params)).status).toBe(409)
      expect(afterMock).not.toHaveBeenCalled()
    })

    it('mails nothing when there is nothing to tell (no address, or the report could not be read)', async () => {
      decideMock.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'rejected', expense_claim_id: null, decided_now: true } })
      noticeMock.mockResolvedValue(null)
      expect((await POST(post({ decision: 'reject' }), params)).status).toBe(200)
      await (afterMock.mock.calls[0][0] as () => Promise<void>)()
      expect(sendMailMock).not.toHaveBeenCalled()
    })
  })

  describe("a purchase the company's own card paid", () => {
    const decided = { id: REPORT_ID, status: 'rejected', decision_reason: 'company_card', expense_claim_id: null, decided_now: true }

    it('files the receipt in Underlag on the member session, says so, and looks for the purchase after the answer', async () => {
      decideMock.mockResolvedValue({ ok: true, data: decided })
      fileMock.mockResolvedValue({ outcome: 'filed', itemId: 'item-1' })
      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await POST(post({ decision: 'company_card' }), params))
      expect(status).toBe(200)
      expect(body.data).toEqual({ ...decided, underlag: 'filed' })
      expect(fileMock).toHaveBeenCalledWith(supabase, mailClient, { companyId: 'company-1', userId: 'user-1', reportId: REPORT_ID }, expect.anything())
      // Two things wait for the answer: the employee's mail and the bank search.
      expect(bankMatchMock).not.toHaveBeenCalled()
      expect(afterMock).toHaveBeenCalledTimes(2)
      await (afterMock.mock.calls[1][0] as () => Promise<void>)()
      expect(bankMatchMock).toHaveBeenCalledWith(mailClient, 'company-1', 'item-1')
    })

    it('answers the decision all the same when the receipt was not filed, and searches for nothing', async () => {
      decideMock.mockResolvedValue({ ok: true, data: decided })
      for (const outcome of ['not_filed', 'already_there']) {
        afterMock.mockClear()
        fileMock.mockResolvedValue({ outcome })
        const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(await POST(post({ decision: 'company_card' }), params))
        expect(status).toBe(200)
        expect(body.data.underlag).toBe(outcome)
        expect(afterMock).toHaveBeenCalledTimes(1)
      }
    })

    it('files again for a decision made before, and tells the employee nothing more', async () => {
      const { decided_now: _once, ...before } = decided
      decideMock.mockResolvedValue({ ok: true, data: before })
      fileMock.mockResolvedValue({ outcome: 'already_there' })
      expect((await POST(post({ decision: 'company_card' }), params)).status).toBe(200)
      expect(fileMock).toHaveBeenCalledTimes(1)
      expect(afterMock).not.toHaveBeenCalled()
    })

    it('files nothing for a refused decision or a plain reject', async () => {
      decideMock.mockResolvedValueOnce({ ok: false, code: 'EMPLOYEE_EXPENSE_REPORT_DECIDED' })
      expect((await POST(post({ decision: 'company_card' }), params)).status).toBe(409)
      decideMock.mockResolvedValueOnce({ ok: true, data: { id: REPORT_ID, status: 'rejected', expense_claim_id: null, decided_now: true } })
      expect((await POST(post({ decision: 'reject' }), params)).status).toBe(200)
      expect(fileMock).not.toHaveBeenCalled()
    })
  })
})
