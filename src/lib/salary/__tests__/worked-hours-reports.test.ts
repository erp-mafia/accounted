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
  checkReportedDay,
  createWorkedHoursReport,
  decideWorkedHoursReport,
  listOwnWorkedHoursReports,
  ownPremiumRules,
  listPendingWorkedHoursReports,
  withdrawWorkedHoursReport,
  workedHoursDecisionRefusalCode,
} from '@/lib/salary/worked-hours-reports'
import { upsertWorkedDays } from '@/lib/salary/worked-days'
import { APPROVAL_WRITE_WINDOW_MS } from '@/lib/salary/report-claim'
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
  shifts: null,
  note: 'Inventering',
  status: 'pending',
  decided_at: null,
  decision_note: null,
  created_at: '2026-12-07T17:00:00Z',
}
/** As the module answers it. */
const row = { ...storedRow, hours: 7.5, start_time: '08:00', end_time: '16:00', shifts: [{ start_time: '08:00', end_time: '16:00' }] }
/** A day with half an hour off, as it is stored. */
const STORED_SHIFTS = [
  { start_time: '08:00:00', end_time: '12:00:00' },
  { start_time: '12:30:00', end_time: '16:00:00' },
]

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
      shifts: null,
      note: 'Inventering',
    })
  })

  it('stores a day whose break has a time as its shifts, with the first start and the last end beside them', async () => {
    mock.enqueue({ data: { ...storedRow, shifts: STORED_SHIFTS } })
    const shifts = [{ start_time: '08:00', end_time: '12:00' }, { start_time: '12:30', end_time: '16:00' }]
    const result = await createWorkedHoursReport(client, employment, USER_ID, { work_date: '2026-12-07', hours: 7.5, shifts })
    const [payload] = mock.findCall('employee_worked_hours_reports', 'insert') as [Record<string, unknown>]
    expect(payload).toMatchObject({ hours: 7.5, start_time: '08:00:00', end_time: '16:00:00', shifts: STORED_SHIFTS })
    expect(result).toEqual({ ok: true, data: { ...row, shifts } })
  })

  it('stores no shift and no note when none was given', async () => {
    mock.enqueue({ data: { ...storedRow, start_time: null, end_time: null, note: null } })
    const result = await createWorkedHoursReport(client, employment, USER_ID, { work_date: '2026-12-07', hours: 4, note: '   ' })
    expect(result).toMatchObject({ ok: true, data: { shifts: [] } })
    const [payload] = mock.findCall('employee_worked_hours_reports', 'insert') as [Record<string, unknown>]
    expect(payload).toMatchObject({ hours: 4, start_time: null, end_time: null, shifts: null, note: null })
  })

  it('answers DUPLICATE when a report for the same day already waits', async () => {
    mock.enqueue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    const result = await createWorkedHoursReport(client, employment, USER_ID, input)
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DUPLICATE' })
  })

  it('answers OUTSIDE_EMPLOYMENT for a day before the start or after the end date', async () => {
    mock.enqueue({
      data: null,
      error: { code: '23514', message: 'EMPLOYEE_WORKED_HOURS_REPORT_OUTSIDE_EMPLOYMENT: 2026-12-07 is not a day of the employment' },
    })
    const result = await createWorkedHoursReport(client, employment, USER_ID, input)
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_OUTSIDE_EMPLOYMENT' })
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

describe('ownPremiumRules', () => {
  const rule = (over: Record<string, unknown> = {}) => ({
    id: 'rule-1',
    company_id: COMPANY_ID,
    name: 'OB',
    applies_to_all_employees: true,
    applies_to_employee_ids: [],
    day_of_week: [6],
    start_time: '12:00:00',
    end_time: '00:00:00',
    amount_form: 'percent_of_hourly',
    premium_percent: '100',
    monthly_divisor: null,
    sek_per_hour: null,
    hourly_divisor: null,
    valid_from: null,
    valid_to: null,
    item_type: 'ob_weekend',
    priority: 0,
    is_active: true,
    ...over,
  })
  const hourly = { salary_type: 'hourly', hourly_rate: 200, monthly_salary: null, employment_degree: 100, hours_per_week: 40 }
  const own = async (rules: unknown[], employee: unknown = hourly) => {
    mock.enqueue({ data: rules })
    mock.enqueue({ data: employee })
    return ownPremiumRules(client, employment)
  }

  it('answers the rules that reach the employee as kronor per hour, and nothing of who else they are for', async () => {
    const [weekend, ...rest] = await own([
      rule({ applies_to_all_employees: false, applies_to_employee_ids: [EMPLOYEE_ID, 'someone-else'], created_by: USER_ID }),
      rule({ id: 'rule-2', applies_to_all_employees: false, applies_to_employee_ids: ['someone-else'] }),
    ])
    expect(rest).toEqual([])
    expect(weekend).toMatchObject({ id: 'rule-1', amount_form: 'sek_per_hour', sek_per_hour: 200, premium_percent: null, applies_to_employee_ids: [] })
    expect(weekend).not.toHaveProperty('company_id')
    expect(weekend).not.toHaveProperty('created_by')
    expect(mock.findCalls('shift_premium_rules', 'eq')).toContainEqual(['company_id', COMPANY_ID])
    expect(mock.findCalls('shift_premium_rules', 'eq')).toContainEqual(['is_active', true])
    expect(mock.findCalls('employees', 'eq')).toEqual([['company_id', COMPANY_ID], ['id', EMPLOYEE_ID]])
  })

  it('leaves out a rule whose form does not pay the employee: part of a monthly salary, for somebody paid by the hour', async () => {
    const divisor = rule({ amount_form: 'monthly_divisor', premium_percent: null, monthly_divisor: '600' })
    expect(await own([divisor])).toEqual([])
    const monthly = { ...hourly, salary_type: 'monthly', hourly_rate: null, monthly_salary: 30000 }
    expect(await own([divisor], monthly)).toMatchObject([{ sek_per_hour: 50 }])
  })

  it('answers none when there are none, or when they or the employee cannot be read', async () => {
    mock.enqueue({ data: [] })
    expect(await ownPremiumRules(client, employment)).toEqual([])
    expect(mock.findCalls('employees', 'select')).toEqual([])
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    expect(await ownPremiumRules(client, employment)).toEqual([])
    expect(await own([rule()], null)).toEqual([])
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
    mock.enqueue({ data: [{ ...storedRow, requested_by: USER_ID }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingWorkedHoursReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({ ok: true, data: [{ ...row, employee_name: 'Anna Andersson', own: false }] })
    expect(mock.findCalls('employee_worked_hours_reports', 'in')).toContainEqual(['status', ['pending', 'approving']])
  })

  it("marks the reader's own report, which they do not decide, and gives out no user id", async () => {
    mock.enqueue({ data: [{ ...storedRow, requested_by: EMPLOYER_ID }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingWorkedHoursReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({ ok: true, data: [{ ...row, employee_name: 'Anna Andersson', own: true }] })
  })

  it('reads every page, not only the first 1000 rows', async () => {
    const page = Array.from({ length: 1000 }, (_, i) => ({ ...storedRow, id: `r-${i}`, requested_by: USER_ID }))
    mock.enqueue({ data: page })
    mock.enqueue({ data: [{ ...storedRow, id: 'r-1000', requested_by: USER_ID }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingWorkedHoursReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result.ok && result.data).toHaveLength(1001)
    expect(mock.findCalls('employee_worked_hours_reports', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
    expect(mock.findCalls('employee_worked_hours_reports', 'order')).toContainEqual(['id', { ascending: true }])
  })

  it('a failed read answers INTERNAL_ERROR', async () => {
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    const result = await listPendingWorkedHoursReports(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})

describe('workedHoursDecisionRefusalCode', () => {
  it('reads the registry code the function names first, and nothing else', () => {
    expect(workedHoursDecisionRefusalCode({ message: 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS: x' })).toBe(
      'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS',
    )
    expect(workedHoursDecisionRefusalCode({ message: 'FORBIDDEN: no write access' })).toBe('FORBIDDEN')
    expect(workedHoursDecisionRefusalCode({ message: 'EMPLOYEE_WORKED_HOURS_REPORT_OWN: x' })).toBe(
      'EMPLOYEE_WORKED_HOURS_REPORT_OWN',
    )
    expect(workedHoursDecisionRefusalCode({ message: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_NOT_EMPLOYED: x' })).toBe(
      'EMPLOYEE_WORKED_HOURS_REPORT_DAY_NOT_EMPLOYED',
    )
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
    shifts: null,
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
      days: [{ work_date: '2026-12-07', hours: 7.5, start_time: '08:00:00', end_time: '16:00:00', shifts: null, notes: 'Inventering' }],
      keepOmitted: true,
      stillOnTime: expect.any(Function),
      // The database lets the write through only while this claim is the report's.
      reportClaim: { reportId: REPORT_ID, claimedAt: CLAIMED_AT },
    })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve', { p_claimed_at: CLAIMED_AT }))
  })

  it('a report without times or note names neither, nor the run link, so the upsert keeps the stored ones, as the calendar does', async () => {
    service.enqueue({ data: { ...claimed, start_time: null, end_time: null, note: null } })
    storedDays([day({ hours: '6.00', start_time: '22:00:00', end_time: '06:00:00', notes: 'Nattpass', salary_run_employee_id: 'sre-1' })])
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    await decideWorkedHoursReport(client, serviceClient, args('approve'))
    const call = vi.mocked(upsertWorkedDays).mock.calls[0][1]
    // Not copied from the read above: a colleague's edit between that read
    // and the write would be overwritten with the older values.
    expect(call.days).toEqual([{ work_date: '2026-12-07', hours: 7.5 }])
    expect(call.keepOmitted).toBe(true)
  })

  it("a reported shift and note replace the day's stored ones; the run link stays", async () => {
    service.enqueue({ data: claimed })
    storedDays([day({ start_time: '22:00:00', end_time: '06:00:00', notes: 'Nattpass', salary_run_employee_id: 'sre-1' })])
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    await decideWorkedHoursReport(client, serviceClient, args('approve'))
    const call = vi.mocked(upsertWorkedDays).mock.calls[0][1]
    expect(call.days).toEqual([
      { work_date: '2026-12-07', hours: 7.5, start_time: '08:00:00', end_time: '16:00:00', shifts: null, notes: 'Inventering' },
    ])
    expect(call.keepOmitted).toBe(true)
  })

  it('writes the day with the break where the employee said it was', async () => {
    service.enqueue({ data: { ...claimed, shifts: STORED_SHIFTS } })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(vi.mocked(upsertWorkedDays).mock.calls[0][1].days).toEqual([
      { work_date: '2026-12-07', hours: 7.5, start_time: '08:00:00', end_time: '16:00:00', shifts: STORED_SHIFTS, notes: 'Inventering' },
    ])
  })

  it('writes the day only within a minute of asking for the claim', async () => {
    const now = vi.spyOn(performance, 'now')
    try {
      now.mockReturnValue(1_000)
      service.enqueue({ data: claimed })
      storedDays()
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
      service.enqueue({ data: { ...claimed, status: 'approved' } })
      await decideWorkedHoursReport(client, serviceClient, args('approve'))
      const stillOnTime = vi.mocked(upsertWorkedDays).mock.calls[0][1].stillOnTime!
      now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS - 1)
      expect(stillOnTime()).toBe(true)
      now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS)
      expect(stillOnTime()).toBe(false)
      expect(APPROVAL_WRITE_WINDOW_MS).toBeLessThan(2 * 60_000)
    } finally {
      now.mockRestore()
    }
  })

  it('a write stopped past that minute releases the claim, writes no day and says the approval timed out', async () => {
    service.enqueue({ data: claimed })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: false, code: 'WORKED_DAYS_WRITE_TOO_LATE' })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_APPROVAL_TIMED_OUT' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('a write the database refused because the claim was taken over meanwhile wrote nothing: someone else has the report', async () => {
    service.enqueue({ data: claimed })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({
      ok: false,
      code: 'WORKED_DAYS_CLAIM_LOST',
      details: { message: 'EMPLOYEE_WORKED_HOURS_REPORT_CLAIM_LOST: x', pg_code: '55P03' },
    })
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS: the claim is no longer this one' } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS' })
    // Nothing was written: no calendar read and no approve. The release is
    // still sent: when the claim only lapsed, nobody else's, it lets the
    // report wait again; when it is gone, the database refuses it.
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('a takeover whose write the database refused for a lost claim says so, not that a day was kept', async () => {
    service.enqueue({ data: { ...claimed, took_over: true } })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: false, code: 'WORKED_DAYS_CLAIM_LOST' })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_IN_PROGRESS', details: undefined })
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
  })

  it("the reporter's own report is refused before any day is written", async () => {
    service.enqueue({
      data: null,
      error: { message: 'EMPLOYEE_WORKED_HOURS_REPORT_OWN: the person who reported the hours does not decide them' },
    })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_OWN' })
    expect(upsertWorkedDays).not.toHaveBeenCalled()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('a failed read of the stored day writes nothing and releases the claim', async () => {
    service.enqueue({ data: claimed })
    mock.enqueue({ data: null, error: { message: 'connection reset' } })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false })
    expect(upsertWorkedDays).not.toHaveBeenCalled()
    // No write was sent, so the calendar is not read again to recover one.
    expect(mock.supabase.from).toHaveBeenCalledTimes(1)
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

  it('a write that failed without a refusal and left no day releases the claim', async () => {
    service.enqueue({ data: claimed })
    storedDays()
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'fetch failed' } })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('a release the database refuses because the day is in the calendar after all approves the report', async () => {
    service.enqueue({ data: claimed })
    storedDays()
    // The upsert went through, or is still under way, but its answer was lost.
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'fetch failed' } })
    service.enqueue({
      data: null,
      error: { message: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_REGISTERED: the reported day is in the calendar; approve the report' },
    })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: true, data: { id: REPORT_ID, status: 'approved', days_registered: 1 } })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(3, ...step('approve', { p_claimed_at: CLAIMED_AT }))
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
        // The same start and end, with a break nobody reported.
        { shifts: STORED_SHIFTS },
      ]) {
        service.enqueue({ data: takenOver })
        storedDays()
        vi.mocked(upsertWorkedDays).mockResolvedValueOnce(refusal)
        mock.enqueue({ data: employeeRow })
        mock.enqueue({ data: [day(other)] })
        const result = await decideWorkedHoursReport(client, serviceClient, args('approve'))
        expect(result).toEqual({ ok: false, code: 'EMPLOYEE_WORKED_HOURS_REPORT_DAY_KEPT' })
      }
      expect(service.supabase.rpc).toHaveBeenCalledTimes(5)
    })

    it('with the day there in the shifts that were reported, approves it', async () => {
      service.enqueue({ data: { ...takenOver, shifts: STORED_SHIFTS } })
      storedDays()
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce(refusal)
      mock.enqueue({ data: employeeRow })
      mock.enqueue({ data: [day({ shifts: STORED_SHIFTS })] })
      service.enqueue({ data: { ...takenOver, status: 'approved' } })
      expect(await decideWorkedHoursReport(client, serviceClient, args('approve'))).toMatchObject({ ok: true, data: { status: 'approved' } })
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

describe('checkReportedDay', () => {
  const EMPLOYEE_ROW = { id: EMPLOYEE_ID, hours_per_week: 40, workdays_per_week: 5 }
  const LOCKED = { ok: false as const, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { salary_run_id: 'run-1' } }
  const registered = (overrides: Record<string, unknown> = {}) => ({
    work_date: '2026-12-07', hours: '7.50', start_time: '08:00:00', end_time: '16:00:00', shifts: null, notes: null, ...overrides,
  })
  /** One read of the calendar's day: the employee, then the days. */
  const calendar = (rows: unknown[]) => {
    mock.enqueue({ data: EMPLOYEE_ROW })
    mock.enqueue({ data: rows })
  }
  const WRITTEN = { ok: true, data: { kept: false } }
  const KEPT = { ok: true, data: { kept: true } }
  const ask = (report: Record<string, unknown> = {}) => checkReportedDay(client, COMPANY_ID, { ...storedRow, ...report } as never)

  it("asks the approval's own write, which writes nothing here, whether the calendar takes the day", async () => {
    calendar([registered({ hours: '4.00' })])
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: true, data: { count: 1, days: [] } })
    expect(await ask()).toEqual(WRITTEN)
    expect(upsertWorkedDays).toHaveBeenCalledTimes(1)
    expect(upsertWorkedDays).toHaveBeenCalledWith(client, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      days: [{ work_date: '2026-12-07', hours: 7.5, start_time: '08:00:00', end_time: '16:00:00', shifts: null, notes: 'Inventering' }],
      keepOmitted: true,
      dryRun: true,
    })
  })

  it('answers what the calendar refuses, with the run it names', async () => {
    for (const days of [[], [registered({ hours: '4.00' })]]) {
      calendar(days)
      if (days.length === 0) mock.enqueue({ data: [] })
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce(LOCKED)
      calendar(days)
      expect(await ask()).toEqual(LOCKED)
    }
  })

  it('says of a locked day that is registered as it is reported that the calendar keeps it: such a report is approved', async () => {
    calendar([registered()])
    vi.mocked(upsertWorkedDays).mockResolvedValueOnce(LOCKED)
    calendar([registered()])
    expect(await ask()).toEqual(KEPT)
  })

  it('never refuses a report whose approval has stalled: until it is approved again it cannot be rejected', async () => {
    for (const [hours, answer] of [['4.00', WRITTEN], ['7.50', KEPT]] as const) {
      calendar([registered({ hours })])
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce(LOCKED)
      calendar([registered({ hours })])
      expect(await ask({ status: 'approving' })).toEqual(answer)
    }
  })

  it('answers a total of hours set on an open run for the period', async () => {
    calendar([])
    mock.enqueue({ data: [{ id: 'run-dec', period_year: 2026, period_month: 12, deviation_period_start: null, deviation_period_end: null }] })
    mock.enqueue({ data: [{ salary_run_id: 'run-dec', hours_worked: '160.00', employee: { salary_type: 'hourly' } }] })
    calendar([])
    calendar([])
    expect(await ask()).toEqual({
      ok: false,
      code: 'EMPLOYEE_WORKED_HOURS_REPORT_PERIOD_TOTAL',
      details: { salary_run_id: 'run-dec', hours_worked: 160 },
    })
    expect(upsertWorkedDays).not.toHaveBeenCalled()
  })

  it('answers a failed read of the calendar', async () => {
    mock.enqueue({ data: EMPLOYEE_ROW })
    mock.enqueue({ data: null, error: { message: 'timeout' } })
    expect(await ask()).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(upsertWorkedDays).not.toHaveBeenCalled()
  })

  it('takes a lock that could not be read for no answer, also when the day is registered as it is reported', async () => {
    for (const status of ['pending', 'approving']) {
      calendar([registered()])
      vi.mocked(upsertWorkedDays).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' })
      expect(await ask({ status })).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    }
  })
})
