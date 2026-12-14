/**
 * Unit tests for lib/salary/pay-input-reports.ts: a tillägg an employee
 * reports is only a request, pinned to the link resolved from their session;
 * approving writes one pay input through upsertPayInputs, source anstalld and
 * the report id as external_ref, and a refusal there leaves the report
 * waiting; rejecting writes nothing to the register.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  createPayInputReport,
  decidePayInputReport,
  listOwnPayInputReports,
  listPendingPayInputReports,
  payInputDecisionRefusalCode,
  withdrawPayInputReport,
} from '@/lib/salary/pay-input-reports'
import { upsertPayInputs } from '@/lib/salary/pay-inputs'
import { APPROVAL_WRITE_WINDOW_MS } from '@/lib/salary/report-claim'
import { packageStartRefusal } from '@/lib/modules/package-gate'

vi.mock('@/lib/salary/pay-inputs', async (original) => ({
  ...(await original<typeof import('@/lib/salary/pay-inputs')>()),
  upsertPayInputs: vi.fn(),
}))

vi.mock('@/lib/modules/package-gate', () => ({
  packageStartRefusal: vi.fn(async () => null),
}))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PAY_TYPE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const EMPLOYER_ID = '22222222-2222-4222-8222-222222222222'

const employment = { id: LOGIN_ID, companyId: COMPANY_ID, employeeId: EMPLOYEE_ID }

/** As PostgREST answers it: numeric as a string. */
const storedRow = {
  id: REPORT_ID,
  employee_id: EMPLOYEE_ID,
  pay_type_id: PAY_TYPE_ID,
  input_date: '2026-12-07',
  quantity: '2.50',
  note: 'Resa till kund',
  status: 'pending',
  decided_at: null,
  decision_note: null,
  created_at: '2026-12-07T17:00:00Z',
}
/** The company's pay types: two open to employees, one closed, one switched off. */
const payTypes = [
  { id: PAY_TYPE_ID, name: 'Restid', default_unit_price: '150.00', is_active: true, employee_reportable: true },
  { id: 'pt-mat', name: 'Mattillägg', default_unit_price: '95.00', is_active: true, employee_reportable: true },
  { id: 'pt-closed', name: 'Bonus', default_unit_price: '1000.00', is_active: true, employee_reportable: false },
  { id: 'pt-off', name: 'Jour', default_unit_price: '80.00', is_active: false, employee_reportable: true },
]
/** As the module answers it. */
const row = { ...storedRow, quantity: 2.5, pay_type_name: 'Restid', unit_price: 150 }

let mock: ReturnType<typeof createQueuedMockSupabase>
let client: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  client = mock.supabase as unknown as SupabaseClient
})

describe('createPayInputReport', () => {
  const input = { pay_type_id: PAY_TYPE_ID, input_date: '2026-12-07', quantity: 2.5, note: '  Resa till kund  ' }

  it('refuses while payroll is switched off for the company', async () => {
    vi.mocked(packageStartRefusal).mockResolvedValueOnce({ code: 'PACKAGE_OFF' } as never)
    const result = await createPayInputReport(client, employment, USER_ID, input)
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_PAY_INPUT_CLOSED' })
    expect(packageStartRefusal).toHaveBeenCalledWith(client, COMPANY_ID, 'payroll')
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('inserts a pending report pinned to the resolved link and the signed-in person', async () => {
    mock.enqueue({ data: storedRow })
    const result = await createPayInputReport(client, employment, USER_ID, input)
    // The page reads the list again after a report: the answer is the stored row.
    expect(result).toEqual({ ok: true, data: { ...storedRow, quantity: 2.5 } })
    expect(mock.supabase.from).toHaveBeenCalledTimes(1)
    const [payload] = mock.findCall('employee_pay_input_reports', 'insert') as [Record<string, unknown>]
    expect(payload).toEqual({
      company_id: COMPANY_ID,
      employee_id: EMPLOYEE_ID,
      login_id: LOGIN_ID,
      requested_by: USER_ID,
      pay_type_id: PAY_TYPE_ID,
      input_date: '2026-12-07',
      quantity: 2.5,
      note: 'Resa till kund',
    })
  })

  it('answers OUTSIDE_EMPLOYMENT for a date before the start or after the end date', async () => {
    mock.enqueue({
      data: null,
      error: { code: '23514', message: 'EMPLOYEE_PAY_INPUT_REPORT_OUTSIDE_EMPLOYMENT: 2026-12-07 is not a day of the employment' },
    })
    const result = await createPayInputReport(client, employment, USER_ID, input)
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_OUTSIDE_EMPLOYMENT' })
  })

  it('answers PAY_TYPE_CLOSED for a pay type closed to employees, switched off or of another company', async () => {
    for (const error of [
      { code: '23514', message: 'EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED: the pay type is not open to employees' },
      { code: '23503', message: 'insert or update violates foreign key constraint' },
    ]) {
      mock.enqueue({ data: null, error })
      const result = await createPayInputReport(client, employment, USER_ID, input)
      expect(result).toEqual({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_CLOSED' })
    }
  })
})

describe('listOwnPayInputReports', () => {
  it('reads only what this person reported, and offers the pay types open to employees', async () => {
    mock.enqueue({ data: [storedRow] })
    mock.enqueue({ data: payTypes })
    const result = await listOwnPayInputReports(client, employment, USER_ID)
    expect(result).toEqual({
      ok: true,
      data: {
        reports: [row],
        // Sorted by name; switched off and closed ones are not offered.
        pay_types: [
          { id: 'pt-mat', name: 'Mattillägg', unit_price: 95 },
          { id: PAY_TYPE_ID, name: 'Restid', unit_price: 150 },
        ],
      },
    })
    const filters = mock.findCalls('employee_pay_input_reports', 'eq')
    expect(filters).toContainEqual(['company_id', COMPANY_ID])
    expect(filters).toContainEqual(['employee_id', EMPLOYEE_ID])
    expect(filters).toContainEqual(['requested_by', USER_ID])
    expect(mock.findCalls('salary_pay_types', 'eq')).toContainEqual(['company_id', COMPANY_ID])
  })

  it('answers INTERNAL_ERROR when either read fails', async () => {
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    mock.enqueue({ data: payTypes })
    expect(await listOwnPayInputReports(client, employment, USER_ID)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})

describe('withdrawPayInputReport', () => {
  it('withdraws a waiting report of the same person', async () => {
    mock.enqueue({ data: { id: REPORT_ID } })
    const result = await withdrawPayInputReport(client, employment, USER_ID, REPORT_ID)
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID } })
    const filters = mock.findCalls('employee_pay_input_reports', 'eq')
    expect(filters).toContainEqual(['requested_by', USER_ID])
    expect(filters).toContainEqual(['status', 'pending'])
  })

  it('answers DECIDED for a handled report and NOT_FOUND for one that is not theirs', async () => {
    mock.enqueue({ data: null })
    mock.enqueue({ data: { id: REPORT_ID } })
    expect(await withdrawPayInputReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_PAY_INPUT_REPORT_DECIDED',
    })
    mock.enqueue({ data: null })
    mock.enqueue({ data: null })
    expect(await withdrawPayInputReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_PAY_INPUT_REPORT_NOT_FOUND',
    })
  })
})

describe('listPendingPayInputReports', () => {
  it('names the employee and the pay type of each waiting report, and marks the reader\'s own', async () => {
    mock.enqueue({ data: [{ ...storedRow, requested_by: USER_ID }, { ...storedRow, id: 'r-2', requested_by: EMPLOYER_ID }] })
    mock.enqueue({ data: payTypes })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingPayInputReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({
      ok: true,
      data: [
        { ...row, employee_name: 'Anna Andersson', own: false },
        { ...row, id: 'r-2', employee_name: 'Anna Andersson', own: true },
      ],
    })
    expect(mock.findCalls('employee_pay_input_reports', 'in')).toContainEqual(['status', ['pending', 'approving']])
  })

  it('reads nothing more when nothing waits', async () => {
    mock.enqueue({ data: [] })
    const result = await listPendingPayInputReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({ ok: true, data: [] })
    expect(mock.supabase.from).toHaveBeenCalledTimes(1)
  })

  it('a failed read answers INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    const result = await listPendingPayInputReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})

describe('payInputDecisionRefusalCode', () => {
  it('reads the registry code the function names first, and nothing else', () => {
    expect(payInputDecisionRefusalCode({ message: 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS: x' })).toBe(
      'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS',
    )
    expect(payInputDecisionRefusalCode({ message: 'EMPLOYEE_PAY_INPUT_REPORT_REGISTERED: x' })).toBe(
      'EMPLOYEE_PAY_INPUT_REPORT_REGISTERED',
    )
    expect(payInputDecisionRefusalCode({ message: 'FORBIDDEN: no write access' })).toBe('FORBIDDEN')
    expect(payInputDecisionRefusalCode({ message: 'connection reset' })).toBe('INTERNAL_ERROR')
    expect(payInputDecisionRefusalCode(null)).toBe('INTERNAL_ERROR')
  })
})

describe('decidePayInputReport', () => {
  const CLAIMED_AT = '2026-12-07T10:00:00.123456+00:00'
  /** What the function answers: quantity as a JSON number, with the pay type's code. */
  const claimed = { ...storedRow, quantity: 2.5, pay_type_code: 'RESTID', status: 'approving', decided_at: CLAIMED_AT }
  let service: ReturnType<typeof createQueuedMockSupabase>
  let serviceClient: SupabaseClient
  const args = (decision: 'approve' | 'reject', note?: string) => ({
    companyId: COMPANY_ID,
    reportId: REPORT_ID,
    decision,
    userId: EMPLOYER_ID,
    note,
  })
  const step = (action: string, extra: Record<string, unknown> = {}) => [
    'decide_employee_pay_input_report',
    {
      p_company_id: COMPANY_ID,
      p_report_id: REPORT_ID,
      p_actor: EMPLOYER_ID,
      p_action: action,
      p_claimed_at: null,
      p_note: null,
      ...extra,
    },
  ]
  const refusal = {
    ok: false as const,
    code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
    details: { salary_run_id: 'run-1' },
  }
  const written = { ok: true as const, data: { source: 'anstalld', inserted: 1, updated: 0, unchanged: 0 } }

  beforeEach(() => {
    service = createQueuedMockSupabase()
    serviceClient = service.supabase as unknown as SupabaseClient
  })

  it('rejects a pending report through the locked decision and writes nothing to the register', async () => {
    service.enqueue({ data: { ...claimed, status: 'rejected' } })
    const result = await decidePayInputReport(client, serviceClient, args('reject', ' Fel datum '))
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'rejected' } })
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(service.supabase.rpc).toHaveBeenCalledWith(...step('reject', { p_note: 'Fel datum' }))
    expect(upsertPayInputs).not.toHaveBeenCalled()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('approving claims first, writes the pay input on the member session, then approves that claim', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertPayInputs).mockResolvedValueOnce(written as never)
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    const result = await decidePayInputReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'approved' } })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(1, ...step('claim'))
    expect(upsertPayInputs).toHaveBeenCalledWith(client, {
      companyId: COMPANY_ID,
      request: {
        source: 'anstalld',
        rows: [{ employee_id: EMPLOYEE_ID, pay_type_code: 'RESTID', date: '2026-12-07', quantity: 2.5, external_ref: REPORT_ID }],
      },
      stillOnTime: expect.any(Function),
      // The database lets the write through only while this claim is the report's.
      reportClaim: { reportId: REPORT_ID, claimedAt: CLAIMED_AT },
    })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve', { p_claimed_at: CLAIMED_AT }))
  })

  it('writes the pay input only within a minute of asking for the claim', async () => {
    const now = vi.spyOn(performance, 'now')
    try {
      now.mockReturnValue(1_000)
      service.enqueue({ data: claimed })
      vi.mocked(upsertPayInputs).mockResolvedValueOnce(written as never)
      service.enqueue({ data: { ...claimed, status: 'approved' } })
      await decidePayInputReport(client, serviceClient, args('approve'))
      const stillOnTime = vi.mocked(upsertPayInputs).mock.calls[0][1].stillOnTime!
      now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS - 1)
      expect(stillOnTime()).toBe(true)
      now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS)
      expect(stillOnTime()).toBe(false)
    } finally {
      now.mockRestore()
    }
  })

  it('a write stopped past that minute releases the claim and says the approval timed out', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertPayInputs).mockResolvedValueOnce({ ok: false, code: 'PAY_INPUTS_WRITE_TOO_LATE' } as never)
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decidePayInputReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_APPROVAL_TIMED_OUT' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('a write the database refused because the claim was taken over wrote nothing: someone else has the report', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertPayInputs).mockResolvedValueOnce({ ok: false, code: 'PAY_INPUTS_CLAIM_LOST' } as never)
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS: the claim is no longer this one' } })
    const result = await decidePayInputReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_IN_PROGRESS' })
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('names a pay type the register refused (switched off or without a price) for this flow', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertPayInputs).mockResolvedValueOnce({
      ok: false,
      code: 'PAY_INPUT_ROWS_REFUSED',
      details: { refused: [{ index: 0, reason: 'pay_type_inactive' }] },
    } as never)
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decidePayInputReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_PAY_TYPE_REFUSED' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
  })

  it('a register refusal releases the claim, so the report waits again, and comes back as it is', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertPayInputs).mockResolvedValueOnce(refusal as never)
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decidePayInputReport(client, serviceClient, args('approve'))
    expect(result).toEqual(refusal)
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('a release the database refuses because the pay input is in the register after all approves the report', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertPayInputs).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' } as never)
    service.enqueue({
      data: null,
      error: { message: 'EMPLOYEE_PAY_INPUT_REPORT_REGISTERED: the reported pay input is in the register; approve the report' },
    })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    const result = await decidePayInputReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'approved' } })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(3, ...step('approve', { p_claimed_at: CLAIMED_AT }))
  })

  it("the reporter's own report is refused before anything is written", async () => {
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_PAY_INPUT_REPORT_OWN: x' } })
    const result = await decidePayInputReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_OWN' })
    expect(upsertPayInputs).not.toHaveBeenCalled()
  })

  describe('a claim that took over a lapsed one', () => {
    const takenOver = { ...claimed, took_over: true }

    it('is never released: with the pay input in the register as reported it approves', async () => {
      service.enqueue({ data: takenOver })
      vi.mocked(upsertPayInputs).mockResolvedValueOnce(refusal as never)
      mock.enqueue({ data: { quantity: '2.50' } })
      service.enqueue({ data: { ...takenOver, status: 'approved' } })
      const result = await decidePayInputReport(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'approved' } })
      expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
      const filters = mock.findCalls('salary_pay_inputs', 'eq')
      expect(filters).toContainEqual(['company_id', COMPANY_ID])
      expect(filters).toContainEqual(['source', 'anstalld'])
      expect(filters).toContainEqual(['external_ref', REPORT_ID])
    })

    it('is never released: with no row it stays approving and answers the refusal', async () => {
      service.enqueue({ data: takenOver })
      vi.mocked(upsertPayInputs).mockResolvedValueOnce(refusal as never)
      mock.enqueue({ data: null })
      const result = await decidePayInputReport(client, serviceClient, args('approve'))
      expect(result).toEqual(refusal)
      expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    })

    it('with the row there with another quantity, keeps it, stays approving and says so', async () => {
      service.enqueue({ data: takenOver })
      vi.mocked(upsertPayInputs).mockResolvedValueOnce(refusal as never)
      mock.enqueue({ data: { quantity: '3.00' } })
      const result = await decidePayInputReport(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: false, code: 'EMPLOYEE_PAY_INPUT_REPORT_KEPT' })
      expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    })
  })
})
