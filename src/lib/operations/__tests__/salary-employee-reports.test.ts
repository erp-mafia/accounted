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

/** A client whose reads answer one row per table: what a dry run reads. */
function readingClient(rows: Record<string, Record<string, unknown> | null>) {
  const writes: string[] = []
  const client = {
    from(table: string) {
      const chain = {
        select: () => chain,
        eq: () => chain,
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
  return { client: client as never, writes }
}

function ctxWith(supabase: unknown): OperationContext {
  return { supabase: supabase as never, companyId: COMPANY_ID, userId: USER_ID, log: {} as never }
}

async function run(op: AnyOperation, raw: Record<string, unknown>, opts: { dryRun?: boolean; supabase?: unknown } = {}): Promise<OperationOutcome<unknown>> {
  return op.run(ctxWith(opts.supabase ?? { tag: 'session' }), op.input.parse(raw), { dryRun: opts.dryRun ?? false })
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
  it('previews the days approval would write, reading the request and writing nothing', async () => {
    const { client, writes } = readingClient({
      employee_absence_requests: { id: REQUEST_ID, employee_id: EMPLOYEE_ID, date_from: '2026-12-21', date_to: '2026-12-25', absence_type: 'vacation', status: 'pending' },
      employees: { first_name: 'Anna', last_name: 'Andersson' },
    })
    const input = { absence_request_id: REQUEST_ID, decision: 'approve', note: 'God jul' }
    const preview = expectPreview(await run(salaryAbsenceRequestsDecide, input, { dryRun: true, supabase: client }))
    // Monday 21 to Friday 25 December: five weekdays, as the approval writes them.
    expect(preview).toMatchObject({ employee_name: 'Anna Andersson', absence_type: 'vacation', days_to_register: 5, decision: 'approve', decision_note: 'God jul' })
    expect(writes).toEqual([])
    expect(svc.decideAbsenceRequest).not.toHaveBeenCalled()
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

  it('previews one day and decides through the service', async () => {
    const { client } = readingClient({
      employee_worked_hours_reports: {
        id: REPORT_ID, employee_id: EMPLOYEE_ID, work_date: '2026-12-12', hours: '7.50', status: 'pending',
        start_time: '16:00:00', end_time: '00:00:00', shifts: [{ start_time: '16:00:00', end_time: '19:00:00' }, { start_time: '19:30:00', end_time: '00:00:00' }],
      },
      employees: { first_name: 'Omar', last_name: 'Haddad' },
    })
    const preview = expectPreview(await run(salaryWorkedHoursReportsDecide, { worked_hours_report_id: REPORT_ID, decision: 'approve' }, { dryRun: true, supabase: client }))
    expect(preview).toMatchObject({
      employee_name: 'Omar Haddad', work_date: '2026-12-12', hours: 7.5, days_to_register: 1,
      // The times are registered too, so the person who approves is shown them.
      shifts: [{ start_time: '16:00', end_time: '19:00' }, { start_time: '19:30', end_time: '00:00' }],
    })

    svc.decideWorkedHoursReport.mockResolvedValue({ ok: true, data: { id: REPORT_ID, status: 'rejected', days_registered: 0 } })
    const data = expectData(await run(salaryWorkedHoursReportsDecide, { worked_hours_report_id: REPORT_ID, decision: 'reject' }))
    expect(svc.decideWorkedHoursReport).toHaveBeenCalledWith({ tag: 'session' }, svc.service, {
      companyId: COMPANY_ID, reportId: REPORT_ID, decision: 'reject', userId: USER_ID, note: null,
    })
    expect(data).toEqual({ worked_hours_report_id: REPORT_ID, status: 'rejected', days_registered: 0 })
  })
})
