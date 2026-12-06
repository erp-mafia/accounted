/**
 * Unit tests for lib/salary/absence-requests.ts: what an employee reports is
 * only a request, pinned to the link resolved from their session; approving
 * writes the days through upsertAbsenceRange and a refusal there leaves the
 * request waiting; rejecting writes no days.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  createAbsenceRequest,
  decideAbsenceRequest,
  listOwnAbsenceRequests,
  listPendingAbsenceRequests,
  withdrawAbsenceRequest,
} from '@/lib/salary/absence-requests'
import { upsertAbsenceRange } from '@/lib/salary/absence'
import { packageStartRefusal } from '@/lib/modules/package-gate'

vi.mock('@/lib/salary/absence', async (original) => ({
  ...(await original<typeof import('@/lib/salary/absence')>()),
  upsertAbsenceRange: vi.fn(),
}))

vi.mock('@/lib/modules/package-gate', () => ({
  packageStartRefusal: vi.fn(async () => null),
}))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const REQUEST_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const EMPLOYER_ID = '22222222-2222-4222-8222-222222222222'

const employment = { id: LOGIN_ID, companyId: COMPANY_ID, employeeId: EMPLOYEE_ID }

const row = {
  id: REQUEST_ID,
  employee_id: EMPLOYEE_ID,
  date_from: '2026-12-07',
  date_to: '2026-12-08',
  absence_type: 'sick',
  hours_per_day: null,
  note: 'Feber',
  status: 'pending',
  decided_at: null,
  decision_note: null,
  created_at: '2026-12-07T07:00:00Z',
}

let mock: ReturnType<typeof createQueuedMockSupabase>
let client: SupabaseClient

beforeEach(() => {
  vi.clearAllMocks()
  mock = createQueuedMockSupabase()
  client = mock.supabase as unknown as SupabaseClient
})

describe('createAbsenceRequest', () => {
  it('refuses an inverted range', async () => {
    const result = await createAbsenceRequest(client, employment, USER_ID, {
      date_from: '2026-12-08',
      date_to: '2026-12-07',
      absence_type: 'sick',
    })
    expect(result).toMatchObject({ ok: false, code: 'ABSENCE_RANGE_TOO_LARGE' })
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('refuses a range of weekend days only', async () => {
    const result = await createAbsenceRequest(client, employment, USER_ID, {
      date_from: '2026-12-05',
      date_to: '2026-12-06',
      absence_type: 'sick',
    })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_NO_WEEKDAYS' })
  })

  it('refuses while payroll is switched off for the company', async () => {
    vi.mocked(packageStartRefusal).mockResolvedValueOnce({ code: 'PACKAGE_OFF' } as never)
    const result = await createAbsenceRequest(client, employment, USER_ID, {
      date_from: '2026-12-07',
      date_to: '2026-12-08',
      absence_type: 'sick',
    })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_CLOSED' })
    expect(packageStartRefusal).toHaveBeenCalledWith(client, COMPANY_ID, 'payroll')
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('inserts a pending request pinned to the resolved link and the signed-in person', async () => {
    mock.enqueue({ data: row })
    const result = await createAbsenceRequest(client, employment, USER_ID, {
      date_from: '2026-12-07',
      date_to: '2026-12-08',
      absence_type: 'sick',
      note: '  Feber  ',
    })
    expect(result).toEqual({ ok: true, data: row })
    const [payload] = mock.findCall('employee_absence_requests', 'insert') as [Record<string, unknown>]
    expect(payload).toEqual({
      company_id: COMPANY_ID,
      employee_id: EMPLOYEE_ID,
      login_id: LOGIN_ID,
      requested_by: USER_ID,
      date_from: '2026-12-07',
      date_to: '2026-12-08',
      absence_type: 'sick',
      hours_per_day: null,
      note: 'Feber',
    })
  })
})

describe('listOwnAbsenceRequests', () => {
  it('reads only what this person reported for this employee and company', async () => {
    mock.enqueue({ data: [row] })
    const result = await listOwnAbsenceRequests(client, employment, USER_ID)
    expect(result).toEqual({ ok: true, data: [row] })
    const filters = mock.findCalls('employee_absence_requests', 'eq')
    expect(filters).toContainEqual(['company_id', COMPANY_ID])
    expect(filters).toContainEqual(['employee_id', EMPLOYEE_ID])
    expect(filters).toContainEqual(['requested_by', USER_ID])
  })
})

describe('withdrawAbsenceRequest', () => {
  it('withdraws a waiting request of the same person', async () => {
    mock.enqueue({ data: { id: REQUEST_ID } })
    const result = await withdrawAbsenceRequest(client, employment, USER_ID, REQUEST_ID)
    expect(result).toEqual({ ok: true, data: { id: REQUEST_ID } })
    const filters = mock.findCalls('employee_absence_requests', 'eq')
    expect(filters).toContainEqual(['requested_by', USER_ID])
    expect(filters).toContainEqual(['status', 'pending'])
  })

  it('answers EMPLOYEE_ABSENCE_REQUEST_DECIDED for a handled request', async () => {
    mock.enqueue({ data: null })
    mock.enqueue({ data: { id: REQUEST_ID } })
    expect(await withdrawAbsenceRequest(client, employment, USER_ID, REQUEST_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED',
    })
  })

  it('answers EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND for a request that is not theirs', async () => {
    mock.enqueue({ data: null })
    mock.enqueue({ data: null })
    expect(await withdrawAbsenceRequest(client, employment, USER_ID, REQUEST_ID)).toEqual({
      ok: false,
      code: 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND',
    })
  })
})

describe('listPendingAbsenceRequests', () => {
  it('names the employee of each waiting request', async () => {
    mock.enqueue({ data: [row] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingAbsenceRequests(client, { companyId: COMPANY_ID })
    expect(result).toEqual({ ok: true, data: [{ ...row, employee_name: 'Anna Andersson' }] })
  })
})

describe('decideAbsenceRequest', () => {
  it('answers EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND outside the company', async () => {
    mock.enqueue({ data: null })
    const result = await decideAbsenceRequest(client, {
      companyId: COMPANY_ID,
      requestId: REQUEST_ID,
      decision: 'approve',
      userId: EMPLOYER_ID,
    })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND' })
  })

  it('answers EMPLOYEE_ABSENCE_REQUEST_DECIDED for a handled request and writes no days', async () => {
    mock.enqueue({ data: { ...row, status: 'withdrawn' } })
    const result = await decideAbsenceRequest(client, {
      companyId: COMPANY_ID,
      requestId: REQUEST_ID,
      decision: 'approve',
      userId: EMPLOYER_ID,
    })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' })
    expect(upsertAbsenceRange).not.toHaveBeenCalled()
  })

  it('approving registers the days through the calendar path, then records the decision', async () => {
    mock.enqueue({ data: row })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({
      ok: true,
      data: { count: 2, hours_per_day: 8, days: [] },
    })
    mock.enqueue({ data: { id: REQUEST_ID } })
    const result = await decideAbsenceRequest(client, {
      companyId: COMPANY_ID,
      requestId: REQUEST_ID,
      decision: 'approve',
      userId: EMPLOYER_ID,
    })
    expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'approved', days_registered: 2 } })
    expect(upsertAbsenceRange).toHaveBeenCalledWith(client, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      from: '2026-12-07',
      to: '2026-12-08',
      absenceType: 'sick',
      hoursPerDay: undefined,
      notes: 'Feber',
    })
    const [payload] = mock.findCall('employee_absence_requests', 'update') as [Record<string, unknown>]
    expect(payload).toMatchObject({ status: 'approved', decided_by: EMPLOYER_ID, decision_note: null })
  })

  it('a calendar refusal comes back as it is and the request keeps waiting', async () => {
    mock.enqueue({ data: row })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-1' },
    })
    const result = await decideAbsenceRequest(client, {
      companyId: COMPANY_ID,
      requestId: REQUEST_ID,
      decision: 'approve',
      userId: EMPLOYER_ID,
    })
    expect(result).toEqual({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-1' },
    })
    expect(mock.findCall('employee_absence_requests', 'update')).toBeUndefined()
  })

  it('rejecting writes no days and keeps the row with the decision', async () => {
    mock.enqueue({ data: row })
    mock.enqueue({ data: { id: REQUEST_ID } })
    const result = await decideAbsenceRequest(client, {
      companyId: COMPANY_ID,
      requestId: REQUEST_ID,
      decision: 'reject',
      userId: EMPLOYER_ID,
      note: 'Registrerad som semester',
    })
    expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'rejected', days_registered: 0 } })
    expect(upsertAbsenceRange).not.toHaveBeenCalled()
    const [payload] = mock.findCall('employee_absence_requests', 'update') as [Record<string, unknown>]
    expect(payload).toMatchObject({ status: 'rejected', decision_note: 'Registrerad som semester' })
    expect(mock.findCall('employee_absence_requests', 'delete')).toBeUndefined()
  })

  it('answers EMPLOYEE_ABSENCE_REQUEST_DECIDED when another decision won the race', async () => {
    mock.enqueue({ data: row })
    mock.enqueue({ data: null })
    const result = await decideAbsenceRequest(client, {
      companyId: COMPANY_ID,
      requestId: REQUEST_ID,
      decision: 'reject',
      userId: EMPLOYER_ID,
    })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' })
  })
})
