/**
 * Unit tests for lib/salary/worked-hours-reports.ts: the hours an employee
 * reports are only a request, pinned to the link resolved from their
 * session; approving writes the day through upsertWorkedDays and a refusal
 * there leaves the report waiting; rejecting writes no day.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  createWorkedHoursReport,
  decideWorkedHoursReport,
  listOwnWorkedHoursReports,
  listPendingWorkedHoursReports,
  withdrawWorkedHoursReport,
  workedHoursDecisionRefusalCode,
} from '@/lib/salary/worked-hours-reports'
import { upsertWorkedDays } from '@/lib/salary/worked-days'
import { packageStartRefusal } from '@/lib/modules/package-gate'

vi.mock('@/lib/salary/worked-days', async (original) => ({
  ...(await original<typeof import('@/lib/salary/worked-days')>()),
  upsertWorkedDays: vi.fn(),
}))

vi.mock('@/lib/modules/package-gate', () => ({
  packageStartRefusal: vi.fn(async () => null),
}))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REPORT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const EMPLOYER_ID = '22222222-2222-4222-8222-222222222222'

const employment = { id: LOGIN_ID, companyId: COMPANY_ID, employeeId: EMPLOYEE_ID }

/** As PostgREST answers it: numeric as a string, time as HH:MM:SS. */
const storedRow = {
  id: REPORT_ID,
  employee_id: EMPLOYEE_ID,
  work_date: '2026-12-07',
  hours: '7.50',
  start_time: '08:00:00',
  end_time: '16:00:00',
  note: 'Inventering',
  status: 'pending',
  decided_at: null,
  decision_note: null,
  created_at: '2026-12-07T17:00:00Z',
}
/** As the module answers it. */
const row = { ...storedRow, hours: 7.5, start_time: '08:00', end_time: '16:00' }

let mock: ReturnType<typeof createQueuedMockSupabase>
let client: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  client = mock.supabase as unknown as SupabaseClient
})

describe('createWorkedHoursReport', () => {
  const input = { work_date: '2026-12-07', hours: 7.5, start_time: '08:00', end_time: '16:00', note: '  Inventering  ' }

  it('refuses while payroll is switched off for the company', async () => {
    vi.mocked(packageStartRefusal).mockResolvedValueOnce({ code: 'PACKAGE_OFF' } as never)
    const result = await createWorkedHoursReport(client, employment, USER_ID, input)
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_CLOSED' })
    expect(packageStartRefusal).toHaveBeenCalledWith(client, COMPANY_ID, 'payroll')
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('inserts a pending report pinned to the resolved link and the signed-in person', async () => {
    mock.enqueue({ data: storedRow })
    const result = await createWorkedHoursReport(client, employment, USER_ID, input)
    expect(result).toEqual({ ok: true, data: row })
    const [payload] = mock.findCall('employee_worked_hours_reports', 'insert') as [Record<string, unknown>]
    expect(payload).toEqual({
      company_id: COMPANY_ID,
      employee_id: EMPLOYEE_ID,
      login_id: LOGIN_ID,
      requested_by: USER_ID,
      work_date: '2026-12-07',
      hours: 7.5,
      start_time: '08:00',
      end_time: '16:00',
      note: 'Inventering',
    })
  })

  it('stores no shift and no note when none was given', async () => {
    mock.enqueue({ data: { ...storedRow, start_time: null, end_time: null, note: null } })
    await createWorkedHoursReport(client, employment, USER_ID, { work_date: '2026-12-07', hours: 4, note: '   ' })
    const [payload] = mock.findCall('employee_worked_hours_reports', 'insert') as [Record<string, unknown>]
    expect(payload).toMatchObject({ hours: 4, start_time: null, end_time: null, note: null })
  })

  it('answers DUPLICATE when a report for the same day already waits', async () => {
    mock.enqueue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    const result = await createWorkedHoursReport(client, employment, USER_ID, input)
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DUPLICATE' })
  })
})

describe('listOwnWorkedHoursReports', () => {
  it('reads only what this person reported for this employee and company', async () => {
    mock.enqueue({ data: [storedRow] })
    const result = await listOwnWorkedHoursReports(client, employment, USER_ID)
    expect(result).toEqual({ ok: true, data: [row] })
    const filters = mock.findCalls('employee_worked_hours_reports', 'eq')
    expect(filters).toContainEqual(['company_id', COMPANY_ID])
    expect(filters).toContainEqual(['employee_id', EMPLOYEE_ID])
    expect(filters).toContainEqual(['requested_by', USER_ID])
  })
})

describe('withdrawWorkedHoursReport', () => {
  it('withdraws a waiting report of the same person', async () => {
    mock.enqueue({ data: { id: REPORT_ID } })
    const result = await withdrawWorkedHoursReport(client, employment, USER_ID, REPORT_ID)
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID } })
    const filters = mock.findCalls('employee_worked_hours_reports', 'eq')
    expect(filters).toContainEqual(['requested_by', USER_ID])
    expect(filters).toContainEqual(['status', 'pending'])
  })

  it('answers DECIDED for a handled report and NOT_FOUND for one that is not theirs', async () => {
    mock.enqueue({ data: null })
    mock.enqueue({ data: { id: REPORT_ID } })
    expect(await withdrawWorkedHoursReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED',
    })
    mock.enqueue({ data: null })
    mock.enqueue({ data: null })
    expect(await withdrawWorkedHoursReport(client, employment, USER_ID, REPORT_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_WORKED_HOURS_REPORT_NOT_FOUND',
    })
  })
})

describe('listPendingWorkedHoursReports', () => {
  it('names the employee of each waiting report', async () => {
    mock.enqueue({ data: [storedRow] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingWorkedHoursReports(client, { companyId: COMPANY_ID })
    expect(result).toEqual({ ok: true, data: [{ ...row, employee_name: 'Anna Andersson' }] })
    expect(mock.findCalls('employee_worked_hours_reports', 'in')).toContainEqual(['status', ['pending', 'approving']])
  })

  it('reads every page, not only the first 1000 rows', async () => {
    const page = Array.from({ length: 1000 }, (_, i) => ({ ...storedRow, id: `r-${i}` }))
    mock.enqueue({ data: page })
    mock.enqueue({ data: [{ ...storedRow, id: 'r-1000' }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingWorkedHoursReports(client, { companyId: COMPANY_ID })
    expect(result.ok && result.data).toHaveLength(1001)
    expect(mock.findCalls('employee_worked_hours_reports', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(mock.findCalls('employee_worked_hours_reports', 'order')).toContainEqual(['id', { ascending: true }])
  })

  it('a failed read answers INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    const result = await listPendingWorkedHoursReports(client, { companyId: COMPANY_ID })
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})

describe('workedHoursDecisionRefusalCode', () => {
  it('reads the registry code the function names first, and nothing else', () => {
    expect(workedHoursDecisionRefusalCode({ message: 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS: x' })).toBe(
      'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS',
    )
    expect(workedHoursDecisionRefusalCode({ message: 'FORBIDDEN: no write access' })).toBe('FORBIDDEN')
    expect(workedHoursDecisionRefusalCode({ message: 'connection reset' })).toBe('INTERNAL_ERROR')
    expect(workedHoursDecisionRefusalCode(null)).toBe('INTERNAL_ERROR')
  })
})

describe('decideWorkedHoursReport', () => {
  const CLAIMED_AT = '2026-12-07T10:00:00.123456+00:00'
  /** What the function answers: hours as JSON number, times as HH:MM:SS. */
  const claimed = { ...storedRow, hours: 7.5, status: 'approving', decided_at: CLAIMED_AT }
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
    'decide_employee_worked_hours_report',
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
  const employeeRow = { id: EMPLOYEE_ID, hours_per_week: 40, workdays_per_week: 5 }
  const day = (overrides: Record<string, unknown> = {}) => ({
    id: 'day-1',
    work_date: '2026-12-07',
    hours: '7.50',
    start_time: '08:00:00',
    end_time: '16:00:00',
    notes: null,
    salary_run_employee_id: null,
    ...overrides,
  })
  /**
   * The calendar's day before the write, read on the member session. With no
   * day on the date the open runs are read next (periodTotalRefusal): none.
   */
  const storedDays = (rows: unknown[] = []) => {
    mock.enqueue({ data: employeeRow })
    mock.enqueue({ data: rows })
    if (rows.length === 0) mock.enqueue({ data: [] })
  }
  /** An open run whose avvikelseperiod is December 2026, and this employee on it. */
  const openRun = { id: 'run-dec', period_year: 2026, period_month: 12, deviation_period_start: null, deviation_period_end: null }
  const rosterRow = (overrides: Record<string, unknown> = {}) => ({
    salary_run_id: 'run-dec',
    hours_worked: '160.00',
    employee: { salary_type: 'hourly' },
    ...overrides,
  })

  beforeEach(() => {
    service = createQueuedMockSupabase()
    serviceClient = service.supabase as unknown as SupabaseClient
  })

  it('rejects a pending report through the locked decision and writes no day', async () => {
    service.enqueue({ data: { ...claimed, status: 'rejected' } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('reject', ' Fel dag '))
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'rejected', days_registered: 0 } })
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(service.supabase.rpc).toHaveBeenCalledWith(...step('reject', { p_note: 'Fel dag' }))
    expect(upsertWorkedDays).not.toHaveBeenCalled()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('approving claims first, registers the day on the member session, then approves that claim', async () => {
    service.enqueue({ data: claimed })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'approved', days_registered: 1 } })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(1, ...step('claim'))
    expect(upsertWorkedDays).toHaveBeenCalledWith(client, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      days: [
        {
          work_date: '2026-12-07',
          hours: 7.5,
          start_time: '08:00:00',
          end_time: '16:00:00',
          notes: 'Inventering',
          salary_run_employee_id: null,
        },
      ],
    })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve', { p_claimed_at: CLAIMED_AT }))
  })

  it('a report without times or note keeps the stored shift, note and run link of the day, as the calendar does', async () => {
    service.enqueue({ data: { ...claimed, start_time: null, end_time: null, note: null } })
    storedDays([day({ hours: '6.00', start_time: '22:00:00', end_time: '06:00:00', notes: 'Nattpass', salary_run_employee_id: 'sre-1' })])
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(vi.mocked(upsertWorkedDays).mock.calls[0][1].days).toEqual([
      {
        work_date: '2026-12-07',
        hours: 7.5,
        start_time: '22:00:00',
        end_time: '06:00:00',
        notes: 'Nattpass',
        salary_run_employee_id: 'sre-1',
      },
    ])
  })

  it("a reported shift and note replace the day's stored ones; the run link stays", async () => {
    service.enqueue({ data: claimed })
    storedDays([day({ start_time: '22:00:00', end_time: '06:00:00', notes: 'Nattpass', salary_run_employee_id: 'sre-1' })])
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(vi.mocked(upsertWorkedDays).mock.calls[0][1].days).toEqual([
      {
        work_date: '2026-12-07',
        hours: 7.5,
        start_time: '08:00:00',
        end_time: '16:00:00',
        notes: 'Inventering',
        salary_run_employee_id: 'sre-1',
      },
    ])
  })

  it('a failed read of the stored day writes nothing and releases the claim', async () => {
    service.enqueue({ data: claimed })
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false })
    expect(upsertWorkedDays).not.toHaveBeenCalled()
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
  })

  it('race: the employee withdrew first, so the claim is refused and no day is written', async () => {
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED: the report is already withdrawn' } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DECIDED' })
    expect(upsertWorkedDays).not.toHaveBeenCalled()
  })

  it('a calendar refusal releases the claim, so the report waits again with no day, and comes back as it is', async () => {
    service.enqueue({ data: claimed })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce(refusal)
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toEqual(refusal)
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('names the 24-hour cap on a day for this flow, and releases the claim', async () => {
    service.enqueue({ data: claimed })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({
      ok: false,
      code: 'WORKED_HOURS_CONFLICT',
      details: { message: 'Total tid för dagen överstiger 24 timmar', pg_code: '23514' },
    })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_OVER_24' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
  })

  describe('a total of hours set on an open run for the period', () => {
    /** No day on the date, then the open run and the roster row. */
    const withRun = (roster: unknown[]) => {
      mock.enqueue({ data: employeeRow })
      mock.enqueue({ data: [] })
      mock.enqueue({ data: [openRun] })
      mock.enqueue({ data: roster })
    }

    it('refuses an approval while the calendar holds no day of the period, and releases the claim', async () => {
      service.enqueue({ data: claimed })
      withRun([rosterRow()])
      mock.enqueue({ data: employeeRow })
      mock.enqueue({ data: [] })
      service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
      const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
      expect(result).toEqual({
        ok: false,
        code: 'EMPLOYEE_WORKED_HOURS_REPORT_PERIOD_TOTAL',
        details: { salary_run_id: 'run-dec', hours_worked: 160 },
      })
      expect(upsertWorkedDays).not.toHaveBeenCalled()
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
      expect(mock.findCalls('salary_runs', 'in')).toContainEqual(['status', ['draft', 'review']])
      expect(mock.findCalls('salary_worked_days', 'gte')).toContainEqual(['work_date', '2026-12-01'])
      expect(mock.findCalls('salary_worked_days', 'lte')).toContainEqual(['work_date', '2026-12-31'])
    })

    it('approves when the calendar already keeps the period, as the total is then not priced', async () => {
      service.enqueue({ data: claimed })
      withRun([rosterRow()])
      mock.enqueue({ data: employeeRow })
      mock.enqueue({ data: [day({ work_date: '2026-12-03' })] })
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
      service.enqueue({ data: { ...claimed, status: 'approved' } })
      const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
      expect(result).toMatchObject({ ok: true, data: { status: 'approved' } })
    })

    it('approves for a monthly-paid employee, or a row without hours', async () => {
      for (const roster of [[rosterRow({ employee: { salary_type: 'monthly' } })], [rosterRow({ hours_worked: null })]]) {
        service.enqueue({ data: claimed })
        withRun(roster)
        vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
        service.enqueue({ data: { ...claimed, status: 'approved' } })
        const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
        expect(result).toMatchObject({ ok: true, data: { status: 'approved' } })
      }
    })

    it('reads no run when a day is already on the date', async () => {
      service.enqueue({ data: claimed })
      storedDays([day({ hours: '4.00' })])
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
      service.enqueue({ data: { ...claimed, status: 'approved' } })
      await decideWorkedHoursReport(client, serviceClient, args('approve'))
      expect(mock.findCalls('salary_runs', 'select')).toEqual([])
    })
  })

  describe('a claim that took over a lapsed one', () => {
    const takenOver = { ...claimed, took_over: true }

    it('is never released: with the day in the calendar as reported it approves', async () => {
      service.enqueue({ data: takenOver })
      storedDays()
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce(refusal)
      mock.enqueue({ data: employeeRow })
      mock.enqueue({ data: [day()] })
      service.enqueue({ data: { ...takenOver, status: 'approved' } })
      const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'approved', days_registered: 1 } })
      expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve', { p_claimed_at: CLAIMED_AT }))
      const filters = mock.findCalls('salary_worked_days', 'eq')
      expect(filters).toContainEqual(['company_id', COMPANY_ID])
      expect(filters).toContainEqual(['employee_id', EMPLOYEE_ID])
    })

    it('is never released: with no day there it stays approving and answers the refusal', async () => {
      service.enqueue({ data: takenOver })
      storedDays()
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce(refusal)
      mock.enqueue({ data: employeeRow })
      mock.enqueue({ data: [] })
      const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
      expect(result).toEqual(refusal)
      expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    })

    it('with the day there with other hours or another shift, keeps it, stays approving and says so', async () => {
      for (const other of [
        { hours: '8.00' },
        { start_time: '07:00:00' },
        { start_time: null, end_time: null },
        // To the second, as the database's reject guard compares.
        { start_time: '08:00:30', end_time: '16:00:30' },
      ]) {
        service.enqueue({ data: takenOver })
        storedDays()
        vi.mocked(upsertWorkedDays).mockResolvedValueOnce(refusal)
        mock.enqueue({ data: employeeRow })
        mock.enqueue({ data: [day(other)] })
        const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
        expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_KEPT' })
      }
      expect(service.supabase.rpc).toHaveBeenCalledTimes(4)
    })

    it('a report without times counts as registered on a day with its hours, whatever times the day kept', async () => {
      service.enqueue({ data: { ...takenOver, start_time: null, end_time: null } })
      storedDays()
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce(refusal)
      mock.enqueue({ data: employeeRow })
      mock.enqueue({ data: [day({ start_time: '22:00:00', end_time: '06:00:00' })] })
      service.enqueue({ data: { ...takenOver, status: 'approved' } })
      const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'approved', days_registered: 1 } })
    })

    it('a reject the database refuses because the day is in the calendar answers DAY_REGISTERED', async () => {
      service.enqueue({
        data: null,
        error: { message: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED: the reported day is in the calendar' },
      })
      const result = await decideWorkedHoursReport(client, serviceClient, args('reject'))
      expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED' })
      expect(upsertWorkedDays).not.toHaveBeenCalled()
    })
  })
})
