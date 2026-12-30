/**
 * Deciding what employees report through their own login, over v1 and MCP
 * (src/lib/operations/salary-employee-reports.ts). The services are mocked
 * (claims, register writes and the database's checks are tested in
 * lib/salary/__tests__/absence-requests.test.ts and worked-hours-reports);
 * pinned here is the operation contract: the inputs, the lists mapped into
 * the output schema, the dry run as the staging preview (it reads the report
 * and writes nothing), the decision passed through with the caller as the
 * decider, refusals passing through, and the approval titles.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const svc = vi.hoisted(() => ({
  listPendingAbsenceRequests: vi.fn(),
  decideAbsenceRequest: vi.fn(),
  listPendingWorkedHoursReports: vi.fn(),
  decideWorkedHoursReport: vi.fn(),
  service: { tag: 'service' },
}))

vi.mock('@/lib/salary/absence-requests', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/absence-requests')>()),
  listPendingAbsenceRequests: svc.listPendingAbsenceRequests,
  decideAbsenceRequest: svc.decideAbsenceRequest,
}))
vi.mock('@/lib/salary/worked-hours-reports', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/worked-hours-reports')>()),
  listPendingWorkedHoursReports: svc.listPendingWorkedHoursReports,
  decideWorkedHoursReport: svc.decideWorkedHoursReport,
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => svc.service }))

import type { AnyOperation, OperationContext, OperationOutcome } from '../types'
import {
  salaryAbsenceRequestsDecide,
  salaryAbsenceRequestsList,
  salaryWorkedHoursReportsDecide,
  salaryWorkedHoursReportsList,
} from '../salary-employee-reports'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const REQUEST_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REPORT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const RUN_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
/** December, approved: it has read the days, so the payroll calendar takes no more of them. */
const LOCKING_RUN = {
  id: RUN_ID, status: 'approved', period_year: 2026, period_month: 12, payment_date: '2026-12-23',
  deviation_period_start: '2026-12-01', deviation_period_end: '2026-12-31', agi_submitted_at: null, corrects_run_id: null,
}

/** A client whose reads answer one row per table, and a list where one is read: what a dry run reads. */
function readingClient(rows: Record<string, Record<string, unknown> | null>, lists: Record<string, unknown[] | Error> = {}) {
  const writes: string[] = []
  const reads: Array<Record<string, unknown>> = []
  const listed = (table: string) => {
    const list = lists[table] ?? []
    return list instanceof Error ? { data: null, error: { message: list.message } } : { data: list, error: null }
  }
  const client = {
    from(table: string) {
      const read: Record<string, unknown> = { table }
      reads.push(read)
      const chain = {
        select: () => chain,
        eq: (column: string, value: unknown) => {
          read[column] = value
          return chain
        },
        in: () => chain,
        gte: () => chain,
        lte: () => chain,
        order: () => chain,
        then: (answer: (result: unknown) => unknown) => Promise.resolve(listed(table)).then(answer),
        maybeSingle: async () => ({ data: rows[table] ?? null, error: null }),
        insert: () => {
          writes.push(table)
          return chain
        },
        update: () => {
          writes.push(table)
          return chain
        },
      }
      return chain
    },
  }
  return { client: client as never, writes, reads }
}

type KeyScopes = OperationContext['keyScopes']

function ctxWith(supabase: unknown, keyScopes: KeyScopes): OperationContext {
  return { supabase: supabase as never, companyId: COMPANY_ID, userId: USER_ID, log: {} as never, keyScopes }
}

async function run(
  op: AnyOperation,
  raw: Record<string, unknown>,
  opts: { dryRun?: boolean; supabase?: unknown; keyScopes?: KeyScopes } = {},
): Promise<OperationOutcome<unknown>> {
  return op.run(ctxWith(opts.supabase ?? { tag: 'session' }, opts.keyScopes), op.input.parse(raw), { dryRun: opts.dryRun ?? false })
}

function expectData(outcome: OperationOutcome<unknown>): Record<string, unknown> {
  if (!outcome.ok || outcome.dryRun) throw new Error(`expected committed data, got ${JSON.stringify(outcome)}`)
  return outcome.data as Record<string, unknown>
}

function expectPreview(outcome: OperationOutcome<unknown>): Record<string, unknown> {
  if (!outcome.ok || !outcome.dryRun) throw new Error(`expected a dry-run preview, got ${JSON.stringify(outcome)}`)
  return outcome.preview
}

function expectFailure(outcome: OperationOutcome<unknown>) {
  if (outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome)}`)
  return outcome
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('salary.absence-requests.list', () => {
  it('maps the waiting requests, with own for the caller', async () => {
    svc.listPendingAbsenceRequests.mockResolvedValue({
      ok: true,
      data: [{
        id: REQUEST_ID, employee_id: EMPLOYEE_ID, employee_name: 'Anna Andersson', date_from: '2026-12-21', date_to: '2026-12-23',
        absence_type: 'vacation', hours_per_day: null, note: 'Jul', status: 'pending', decided_at: null, decision_note: null,
        created_at: '2026-12-10T08:12:00Z', own: false,
      }],
    })
    const data = expectData(await run(salaryAbsenceRequestsList, { employee_id: EMPLOYEE_ID }))
    expect(svc.listPendingAbsenceRequests).toHaveBeenCalledWith({ tag: 'session' }, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, userId: USER_ID })
    expect(data.absence_requests).toEqual([{
      absence_request_id: REQUEST_ID, employee_id: EMPLOYEE_ID, employee_name: 'Anna Andersson', date_from: '2026-12-21',
      date_to: '2026-12-23', absence_type: 'vacation', hours_per_day: null, note: 'Jul', status: 'pending',
      created_at: '2026-12-10T08:12:00Z', own: false,
    }])
    expect(salaryAbsenceRequestsList.output.safeParse(data).success).toBe(true)
  })
})

describe('salary.absence-requests.decide', () => {
  const REQUEST = {
    id: REQUEST_ID, employee_id: EMPLOYEE_ID, date_from: '2026-12-18', date_to: '2026-12-22', absence_type: 'vab', hours_per_day: '4.00',
    note: 'Hämtar från förskolan', status: 'pending',
  }
  const PERSON = { first_name: 'Anna', last_name: 'Andersson', hours_per_week: 30, workdays_per_week: 5 }
  const absence = (absence_date: string, hours: string, notes: string | null = null) => ({ absence_date, absence_type: 'vab', hours, notes })

  it('previews the days approval would write, reading the request and writing nothing', async () => {
    const { client, writes, reads } = readingClient({ employee_absence_requests: REQUEST, employees: PERSON })
    const input = { absence_request_id: REQUEST_ID, decision: 'approve', note: 'God jul' }
    const preview = expectPreview(await run(salaryAbsenceRequestsDecide, input, { dryRun: true, supabase: client }))
    // Friday 18 to Tuesday 22 December: three weekdays, as the approval writes them.
    expect(preview).toEqual({
      absence_request_id: REQUEST_ID,
      decision: 'approve',
      employee_id: EMPLOYEE_ID,
      employee_name: 'Anna Andersson',
      absence_type: 'vab',
      date_from: '2026-12-18',
      date_to: '2026-12-22',
      hours_per_day: 4,
      days_to_register: 3,
      employee_note: 'Hämtar från förskolan',
      decision_note: 'God jul',
    })
    expect(reads).toContainEqual({ table: 'salary_absence_days', company_id: COMPANY_ID, employee_id: EMPLOYEE_ID, absence_type: 'vab' })
    expect(reads.filter((read) => read.company_id !== COMPANY_ID)).toEqual([])
    expect(writes).toEqual([])
    expect(svc.decideAbsenceRequest).not.toHaveBeenCalled()
  })

  it('previews the registered days an approval writes over, and none for a rejection', async () => {
    // Saturday the 19th is registered too, and an approval leaves the weekend alone. The 18th and the 22nd hold one scheduled day already, the latter with the same note.
    const registered = [absence('2026-12-18', '6.00'), absence('2026-12-19', '2.00'), absence('2026-12-21', '2.00', 'Tandläkare'), absence('2026-12-22', '6.00', REQUEST.note)]
    const lists = { salary_absence_days: registered }
    const { client } = readingClient({ employee_absence_requests: { ...REQUEST, hours_per_day: null }, employees: PERSON }, lists)
    const decide = async (decision: string) =>
      expectPreview(await run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision }, { dryRun: true, supabase: client }))
    expect(await decide('approve')).toMatchObject({
      hours_per_day: 6,
      days_to_register: 3,
      overwritten_days: [{ absence_date: '2026-12-21', hours: 2, notes: 'Tandläkare' }],
    })
    const rejected = await decide('reject')
    expect(rejected).toMatchObject({ days_to_register: 0 })
    expect(rejected).not.toHaveProperty('overwritten_days')
  })

  it('tells a key without payroll:read which dates are registered already, and neither what they hold nor what the employee wrote', async () => {
    // The 18th stays as it is, and Saturday the 19th is not written.
    const days = [absence('2026-12-18', '4.00', REQUEST.note), absence('2026-12-19', '2.00'), absence('2026-12-21', '2.00', 'Tandläkare')]
    const preview = async (keyScopes: KeyScopes, registered = days, decision = 'approve') => {
      const { client } = readingClient({ employee_absence_requests: REQUEST, employees: PERSON }, { salary_absence_days: registered })
      const input = { absence_request_id: REQUEST_ID, decision, note: 'God jul' }
      return expectPreview(await run(salaryAbsenceRequestsDecide, input, { dryRun: true, supabase: client, keyScopes }))
    }
    const facts = {
      absence_request_id: REQUEST_ID, decision: 'approve', employee_id: EMPLOYEE_ID, employee_name: 'Anna Andersson', absence_type: 'vab',
      date_from: '2026-12-18', date_to: '2026-12-22', hours_per_day: 4, days_to_register: 3, decision_note: 'God jul',
    }
    expect(await preview(['payroll:write'])).toEqual({ ...facts, overwritten_dates: ['2026-12-18', '2026-12-21'] })
    expect(await preview(['payroll:write'], [])).toEqual(facts)
    expect(await preview(['payroll:write'], days, 'reject')).toEqual({ ...facts, decision: 'reject', days_to_register: 0 })
    // A key that reads the calendar is told, and so is the member in the app's own chat, who brings no key.
    const told = { ...facts, overwritten_days: [{ absence_date: '2026-12-21', hours: 2, notes: 'Tandläkare' }], employee_note: REQUEST.note }
    expect(await preview(['payroll:write', 'payroll:read'])).toEqual(told)
    expect(await preview(undefined)).toEqual(told)
  })

  it('stages no approval of days a salary run has read, and says which run; the request can still be rejected', async () => {
    const lists = { salary_runs: [LOCKING_RUN], salary_absence_days: [absence('2026-12-18', '4.00')] }
    const { client, writes } = readingClient({ employee_absence_requests: REQUEST, employees: PERSON }, lists)
    const decide = (decision: string) => run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision }, { dryRun: true, supabase: client })
    const failure = expectFailure(await decide('approve'))
    expect(failure.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
    expect(failure.details).toMatchObject({ salary_run_id: RUN_ID, locked_dates: ['2026-12-18', '2026-12-21', '2026-12-22'] })
    expect(failure.messageSv).toContain('lönekörning 2026-12 (godkänd')
    expect(expectPreview(await decide('reject'))).toMatchObject({ decision: 'reject', days_to_register: 0 })
    expect(writes).toEqual([])
  })

  it('previews an approval of locked days only when they are registered as reported, notes and all left alone, or when it has stalled', async () => {
    const approve = async (request: Record<string, unknown>, hours: string, keyScopes?: KeyScopes) => {
      const days = ['2026-12-18', '2026-12-21', '2026-12-22'].map((date) => absence(date, hours, 'Tandläkare'))
      const { client } = readingClient({ employee_absence_requests: request, employees: PERSON }, { salary_runs: [LOCKING_RUN], salary_absence_days: days })
      return run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision: 'approve' }, { dryRun: true, supabase: client, keyScopes })
    }
    const preview = expectPreview(await approve(REQUEST, '4.00'))
    expect(preview).toMatchObject({ days_to_register: 3 })
    expect(preview).not.toHaveProperty('overwritten_days')
    expect(expectPreview(await approve(REQUEST, '4.00', ['payroll:write']))).not.toHaveProperty('overwritten_dates')
    // Without hours, the database takes no registered day for the request's own.
    expect(expectFailure(await approve({ ...REQUEST, hours_per_day: null }, '6.00')).code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
    // A stalled one is approved again to take its claim over; until then it cannot be rejected.
    expect(expectPreview(await approve({ ...REQUEST, status: 'approving' }, '6.00'))).toMatchObject({ days_to_register: 3 })
  })

  it('stages nothing when the registered days cannot be read', async () => {
    const { client } = readingClient({ employee_absence_requests: REQUEST, employees: PERSON }, { salary_absence_days: new Error('timeout') })
    const input = { absence_request_id: REQUEST_ID, decision: 'approve' }
    expect(expectFailure(await run(salaryAbsenceRequestsDecide, input, { dryRun: true, supabase: client })).code).toBe('INTERNAL_ERROR')
  })

  it('refuses in the preview a request already decided or missing', async () => {
    const decided = readingClient({ employee_absence_requests: { id: REQUEST_ID, employee_id: EMPLOYEE_ID, date_from: '2026-12-21', date_to: '2026-12-21', absence_type: 'sick', status: 'withdrawn' } })
    expect(expectFailure(await run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision: 'reject' }, { dryRun: true, supabase: decided.client })).code).toBe('EMPLOYEE_ABSENCE_REQUEST_DECIDED')
    const missing = readingClient({})
    expect(expectFailure(await run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision: 'approve' }, { dryRun: true, supabase: missing.client })).code).toBe('EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND')
  })

  it('decides through the service with the caller as the decider and the note', async () => {
    svc.decideAbsenceRequest.mockResolvedValue({ ok: true, data: { id: REQUEST_ID, status: 'approved', days_registered: 3 } })
    const data = expectData(await run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision: 'approve', note: ' God jul ' }))
    expect(svc.decideAbsenceRequest).toHaveBeenCalledWith({ tag: 'session' }, svc.service, {
      companyId: COMPANY_ID, requestId: REQUEST_ID, decision: 'approve', userId: USER_ID, note: 'God jul',
    })
    expect(data).toEqual({ absence_request_id: REQUEST_ID, status: 'approved', days_registered: 3 })
  })

  it('passes a register lock through with the run it names', async () => {
    svc.decideAbsenceRequest.mockResolvedValue({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-1', period_year: 2026, period_month: 12, status: 'approved', employee_id: EMPLOYEE_ID, dates: ['2026-12-21'] },
    })
    const failure = expectFailure(await run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision: 'approve' }))
    expect(failure.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
    expect(failure.details).toMatchObject({ salary_run_id: 'run-1' })
  })

  it('refuses a request the decider made themselves', async () => {
    svc.decideAbsenceRequest.mockResolvedValue({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_OWN' })
    expect(expectFailure(await run(salaryAbsenceRequestsDecide, { absence_request_id: REQUEST_ID, decision: 'approve' })).code).toBe('EMPLOYEE_ABSENCE_REQUEST_OWN')
  })

  it('accepts only approve or reject, and titles the proposal by the decision', () => {
    expect(salaryAbsenceRequestsDecide.input.safeParse({ absence_request_id: REQUEST_ID, decision: 'maybe' }).success).toBe(false)
    const title = salaryAbsenceRequestsDecide.mcp!.stage!.title
    expect(String(title({ absence_request_id: REQUEST_ID, decision: 'approve' }))).toBe('Godkänn rapporterad frånvaro')
    expect(String(title({ absence_request_id: REQUEST_ID, decision: 'reject' }))).toBe('Avslå rapporterad frånvaro')
    const named = { employee_name: 'Anna Andersson' }
    expect(String(title({ decision: 'approve' }, named))).toBe('Godkänn rapporterad frånvaro för Anna Andersson')
    expect(String(title({ decision: 'reject' }, named))).toBe('Avslå rapporterad frånvaro för Anna Andersson')
  })
})

describe('salary.worked-hours-reports', () => {
  it('lists the waiting reports with hours as numbers', async () => {
    svc.listPendingWorkedHoursReports.mockResolvedValue({
      ok: true,
      data: [{
        id: REPORT_ID, employee_id: EMPLOYEE_ID, employee_name: 'Omar Haddad', work_date: '2026-12-12', hours: '7.50',
        start_time: '16:00', end_time: '23:30', shifts: [{ start_time: '16:00', end_time: '23:30' }],
        note: null, status: 'approving', decided_at: null, decision_note: null,
        created_at: '2026-12-12T23:41:00Z', own: false,
      }],
    })
    const data = expectData(await run(salaryWorkedHoursReportsList, {}))
    expect(data.worked_hours_reports).toEqual([
      expect.objectContaining({
        worked_hours_report_id: REPORT_ID, hours: 7.5, status: 'approving', shifts: [{ start_time: '16:00', end_time: '23:30' }],
      }),
    ])
    expect(salaryWorkedHoursReportsList.output.safeParse(data).success).toBe(true)
  })

  const shift = (start_time: string, end_time: string) => ({ start_time, end_time })
  const REPORT = {
    id: REPORT_ID, employee_id: EMPLOYEE_ID, work_date: '2026-12-12', hours: '7.50', status: 'pending', note: 'Stängde själv',
    start_time: '16:00:00', end_time: '00:00:00', shifts: [shift('16:00:00', '19:00:00'), shift('19:30:00', '00:00:00')],
  }
  const PERSON = { first_name: 'Omar', last_name: 'Haddad' }
  const REGISTERED = { work_date: '2026-12-12', hours: '6.00', start_time: '10:00:00', end_time: '16:00:00', shifts: null, notes: 'Butik' }
  const decide = async (
    decision: string,
    report: Record<string, unknown>,
    registered: unknown[] | Error = [],
    runs: unknown[] = [],
    roster: unknown[] = [],
    keyScopes?: KeyScopes,
  ) => {
    const lists = { salary_worked_days: registered, salary_runs: runs, salary_run_employees: roster }
    const { client, reads, writes } = readingClient({ employee_worked_hours_reports: report, employees: PERSON }, lists)
    const input = { worked_hours_report_id: REPORT_ID, decision, note: 'Tack' }
    return { reads, writes, outcome: await run(salaryWorkedHoursReportsDecide, input, { dryRun: true, supabase: client, keyScopes }) }
  }

  it('previews the day that is reported, with its times and what the two say', async () => {
    const { outcome, reads } = await decide('approve', REPORT)
    expect(expectPreview(outcome)).toEqual({
      worked_hours_report_id: REPORT_ID,
      decision: 'approve',
      employee_id: EMPLOYEE_ID,
      employee_name: 'Omar Haddad',
      work_date: '2026-12-12',
      hours: 7.5,
      // The times are registered too, so the person who approves is shown them.
      start_time: '16:00',
      end_time: '00:00',
      shifts: [shift('16:00', '19:00'), shift('19:30', '00:00')],
      notes: 'Stängde själv',
      carried_to_run_id: null,
      days_to_register: 1,
      employee_note: 'Stängde själv',
      decision_note: 'Tack',
    })
    expect(reads).toContainEqual({ table: 'salary_worked_days', company_id: COMPANY_ID, employee_id: EMPLOYEE_ID })
    expect(reads.filter((read) => read.company_id !== COMPANY_ID)).toEqual([])
  })

  it('previews the registered hours an approval writes over, and none for a rejection', async () => {
    const replaces = { hours: 6, shifts: [shift('10:00', '16:00')], notes: 'Butik' }
    expect(expectPreview((await decide('approve', REPORT, [REGISTERED])).outcome)).toMatchObject({ hours: 7.5, replaces })
    const rejected = expectPreview((await decide('reject', REPORT, [REGISTERED])).outcome)
    expect(rejected).toMatchObject({ hours: 7.5, days_to_register: 0 })
    expect(rejected).not.toHaveProperty('replaces')
  })

  it('previews the registered times, note and later salary run that a report without them keeps', async () => {
    const hoursAlone = { ...REPORT, note: null, start_time: null, end_time: null, shifts: null }
    const { outcome } = await decide('approve', hoursAlone, [{ ...REGISTERED, carried_to_run_id: RUN_ID }])
    expect(expectPreview(outcome)).toMatchObject({
      hours: 7.5,
      start_time: '10:00',
      end_time: '16:00',
      shifts: [shift('10:00', '16:00')],
      notes: 'Butik',
      carried_to_run_id: RUN_ID,
      replaces: { hours: 6, shifts: [shift('10:00', '16:00')], notes: 'Butik' },
      employee_note: null,
    })
    // A rejection keeps nothing: the day is shown as it was reported.
    const rejected = expectPreview((await decide('reject', hoursAlone, [{ ...REGISTERED, carried_to_run_id: RUN_ID }])).outcome)
    expect(rejected).toMatchObject({ hours: 7.5, start_time: null, end_time: null, shifts: [], notes: null, carried_to_run_id: null })
  })

  it('tells a key without payroll:read the day as it was reported and that it is registered already, and nothing the calendar holds or the employee wrote', async () => {
    const preview = async (keyScopes: KeyScopes, report: Record<string, unknown>, registered: unknown[], decision = 'approve') =>
      expectPreview((await decide(decision, report, registered, [], [], keyScopes)).outcome)
    const later = { ...REGISTERED, carried_to_run_id: RUN_ID }
    const facts = {
      worked_hours_report_id: REPORT_ID, decision: 'approve', employee_id: EMPLOYEE_ID, employee_name: 'Omar Haddad', work_date: '2026-12-12',
      hours: 7.5, start_time: '16:00', end_time: '00:00', shifts: [shift('16:00', '19:00'), shift('19:30', '00:00')], days_to_register: 1, decision_note: 'Tack',
    }
    expect(await preview(['payroll:write'], REPORT, [later])).toEqual({ ...facts, overwritten_dates: ['2026-12-12'] })
    const same = { ...REGISTERED, hours: '7.50', shifts: REPORT.shifts, start_time: '16:00', end_time: '00:00', notes: REPORT.note }
    expect(await preview(['payroll:write'], REPORT, [same])).toEqual({ ...facts, overwritten_dates: ['2026-12-12'] })
    expect(await preview(['payroll:write'], REPORT, [])).toEqual(facts)
    expect(await preview(['payroll:write'], REPORT, [later], 'reject')).toEqual({ ...facts, decision: 'reject', days_to_register: 0 })
    // The registered times that a report without them keeps are the calendar's to tell.
    const hoursAlone = { ...REPORT, start_time: null, end_time: null, shifts: null }
    expect(await preview(['payroll:write'], hoursAlone, [later])).toMatchObject({ start_time: null, end_time: null, shifts: [] })
    const told = await preview(['payroll:write', 'payroll:read'], hoursAlone, [later])
    expect(told).toMatchObject({ start_time: '10:00', carried_to_run_id: RUN_ID, replaces: { notes: 'Butik' }, employee_note: 'Stängde själv' })
    expect(await preview(undefined, hoursAlone, [later])).toEqual(told)
  })

  it('says of a day already registered as reported that nothing is written over', async () => {
    const same = { ...REGISTERED, hours: '7.50', start_time: '16:00:17', end_time: '23:30:00' }
    const { outcome } = await decide('approve', { ...REPORT, note: null, start_time: null, end_time: null, shifts: null }, [same])
    expect(expectPreview(outcome)).not.toHaveProperty('replaces')
  })

  it('stages no approval of a day a salary run has read, and says which run; the report can still be rejected', async () => {
    for (const registered of [[], [REGISTERED]]) {
      const { outcome, writes } = await decide('approve', REPORT, registered, [LOCKING_RUN])
      const failure = expectFailure(outcome)
      expect(failure.code).toBe('SALARY_REGISTER_DATES_LOCKED_BY_RUN')
      expect(failure.details).toMatchObject({ salary_run_id: RUN_ID, locked_dates: ['2026-12-12'] })
      expect(failure.messageSv).toContain('lönekörning 2026-12 (godkänd')
      expect(writes).toEqual([])
      expect(expectPreview((await decide('reject', REPORT, registered, [LOCKING_RUN])).outcome)).toMatchObject({ days_to_register: 0 })
    }
  })

  it('previews an approval of a locked day only when it is registered as reported, note and all left alone, or when it has stalled', async () => {
    const same = { ...REGISTERED, hours: '7.50', start_time: '16:00:00', end_time: '00:00:00', shifts: REPORT.shifts }
    const preview = expectPreview((await decide('approve', REPORT, [same], [LOCKING_RUN])).outcome)
    expect(preview).toMatchObject({ hours: 7.5, shifts: [shift('16:00', '19:00'), shift('19:30', '00:00')], notes: 'Butik', employee_note: 'Stängde själv', days_to_register: 1 })
    expect(preview).not.toHaveProperty('replaces')
    expect(expectPreview((await decide('approve', REPORT, [same], [LOCKING_RUN], [], ['payroll:write'])).outcome)).not.toHaveProperty('overwritten_dates')
    // A stalled one is approved again to take its claim over; until then it cannot be rejected.
    const stalled = { ...REPORT, status: 'approving' }
    expect(expectPreview((await decide('approve', stalled, [REGISTERED], [LOCKING_RUN])).outcome)).toMatchObject({ days_to_register: 1 })
  })

  it('stages no approval of a day whose period has a total of hours on an open run', async () => {
    const draft = { ...LOCKING_RUN, status: 'draft' }
    const total = { salary_run_id: RUN_ID, hours_worked: '160.00', employee: { salary_type: 'hourly' } }
    const failure = expectFailure((await decide('approve', REPORT, [], [draft], [total])).outcome)
    expect(failure.code).toBe('EMPLOYEE_WORKED_HOURS_REPORT_PERIOD_TOTAL')
    expect(failure.details).toEqual({ salary_run_id: RUN_ID, hours_worked: 160 })
    expect(expectPreview((await decide('reject', REPORT, [], [draft], [total])).outcome)).toMatchObject({ days_to_register: 0 })
  })

  it('stages nothing when the registered day cannot be read', async () => {
    expect(expectFailure((await decide('approve', REPORT, new Error('timeout'))).outcome).code).toBe('INTERNAL_ERROR')
  })

  it('titles the proposal by the decision and the employee', () => {
    const title = salaryWorkedHoursReportsDecide.mcp!.stage!.title
    expect(String(title({ decision: 'approve' }))).toBe('Godkänn rapporterade timmar')
    expect(String(title({ decision: 'reject' }))).toBe('Avslå rapporterade timmar')
    const named = { employee_name: 'Omar Haddad' }
    expect(String(title({ decision: 'approve' }, named))).toBe('Godkänn rapporterade timmar för Omar Haddad')
    expect(String(title({ decision: 'reject' }, named))).toBe('Avslå rapporterade timmar för Omar Haddad')
  })

  it('decides through the service', async () => {

    svc.decideWorkedHoursReport.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'rejected', days_registered: 0 } })
    const data = expectData(await run(salaryWorkedHoursReportsDecide, { worked_hours_report_id: REPORT_ID, decision: 'reject' }))
    expect(svc.decideWorkedHoursReport).toHaveBeenCalledWith({ tag: 'session' }, svc.service, {
      companyId: COMPANY_ID, reportId: REPORT_ID, decision: 'reject', userId: USER_ID, note: null,
    })
    expect(data).toEqual({ worked_hours_report_id: REPORT_ID, status: 'rejected', days_registered: 0 })
  })
})
