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
  checkRequestedDays,
  createAbsenceRequest,
  decideAbsenceRequest,
  decisionRefusalCode,
  listOwnAbsenceRequests,
  listPendingAbsenceRequests,
  withdrawAbsenceRequest,
} from '@/lib/salary/absence-requests'
import { upsertAbsenceRange } from '@/lib/salary/absence'
import { APPROVAL_WRITE_WINDOW_MS } from '@/lib/salary/report-claim'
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

  describe('vacation', () => {
    const vacation = (date_from: string, date_to: string) =>
      createAbsenceRequest(client, employment, USER_ID, { date_from, date_to, absence_type: 'vacation' })
    const worksDaysPerWeek = (workdays_per_week: number) =>
      mock.enqueue({ data: { id: EMPLOYEE_ID, hours_per_week: 8 * workdays_per_week, workdays_per_week } })

    it('refuses a period that holds no vacation day: julafton and juldagen', async () => {
      expect(await vacation('2026-12-24', '2026-12-25')).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_NO_WEEKDAYS' })
      expect(mock.supabase.from).not.toHaveBeenCalled()
    })

    it('takes a whole Christmas week at five days a week', async () => {
      worksDaysPerWeek(5)
      mock.enqueue({ data: { ...row, absence_type: 'vacation' } })
      expect(await vacation('2026-12-21', '2026-12-25')).toMatchObject({ ok: true })
      const [payload] = mock.findCall('employee_absence_requests', 'insert') as [Record<string, unknown>]
      expect(payload).toMatchObject({ absence_type: 'vacation', date_from: '2026-12-21', date_to: '2026-12-25', hours_per_day: null })
    })

    it('refuses the same week at four days a week, when nobody can tell which day was free', async () => {
      worksDaysPerWeek(4)
      expect(await vacation('2026-12-14', '2026-12-25')).toEqual({
        ok: false,
        code: 'EMPLOYEE_ABSENCE_REQUEST_VACATION_HOLIDAY_WEEK',
        // The week with julafton, not the plain one before it.
        messageSv: expect.stringContaining('veckan från 2026-12-21 har en helgdag'),
        messageEn: expect.stringContaining('the week from 2026-12-21 has a public holiday'),
      })
      expect(mock.findCall('employee_absence_requests', 'insert')).toBeUndefined()
    })

    it('takes three whole weeks in July at four days a week', async () => {
      worksDaysPerWeek(4)
      mock.enqueue({ data: { ...row, absence_type: 'vacation' } })
      expect(await vacation('2026-07-06', '2026-07-24')).toMatchObject({ ok: true })
    })

    it('reports nothing when the schedule cannot be read', async () => {
      mock.enqueue({ data: null, error: { message: 'down' } })
      expect(await vacation('2026-07-06', '2026-07-10')).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
      expect(mock.findCall('employee_absence_requests', 'insert')).toBeUndefined()
    })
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
    mock.enqueue({ data: [{ ...row, requested_by: USER_ID }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listPendingAbsenceRequests(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({ ok: true, data: [{ ...row, employee_name: 'Anna Andersson', own: false }] })
    expect(mock.findCalls('employee_absence_requests', 'in')).toContainEqual(['status', ['pending', 'approving']])
  })

  it('marks a request the reader made through an employee login of their own, and keeps who reported to itself', async () => {
    mock.enqueue({ data: [{ ...row, requested_by: EMPLOYER_ID }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, first_name: 'Mia', last_name: 'Medlem' }] })
    const result = await listPendingAbsenceRequests(client, { companyId: COMPANY_ID, userId: EMPLOYER_ID })
    expect(result).toEqual({ ok: true, data: [{ ...row, employee_name: 'Mia Medlem', own: true }] })
  })
})

describe('decideAbsenceRequest', () => {
  const CLAIMED_AT = '2026-12-07T10:00:00.123456+00:00'
  const claimed = { ...row, status: 'approving', decided_at: CLAIMED_AT }
  let service: ReturnType<typeof createQueuedMockSupabase>
  let serviceClient: SupabaseClient
  const args = (decision: 'approve' | 'reject', note?: string) => ({
    companyId: COMPANY_ID,
    requestId: REQUEST_ID,
    decision,
    userId: EMPLOYER_ID,
    note,
  })
  const step = (action: string, extra: Record<string, unknown> = {}) => [
    'decide_employee_absence_request',
    {
      p_company_id: COMPANY_ID,
      p_request_id: REQUEST_ID,
      p_actor: EMPLOYER_ID,
      p_action: action,
      p_claimed_at: null,
      p_note: null,
      ...extra,
    },
  ]

  beforeEach(() => {
    service = createQueuedMockSupabase()
    serviceClient = service.supabase as unknown as SupabaseClient
  })

  it('rejects a pending request through the locked decision and writes no days', async () => {
    service.enqueue({ data: { ...row, status: 'rejected', decided_at: CLAIMED_AT } })
    const result = await decideAbsenceRequest(client, serviceClient, args('reject', ' Registrerad som semester '))
    expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'rejected', days_registered: 0 } })
    expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(service.supabase.rpc).toHaveBeenCalledWith(...step('reject', { p_note: 'Registrerad som semester' }))
    expect(upsertAbsenceRange).not.toHaveBeenCalled()
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('approving claims first, registers the days on the member session, then approves that claim', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: true, data: { count: 2, hours_per_day: 8, days: [], skipped_weekend_dates: [] } })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'approved', days_registered: 2 } })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(1, ...step('claim'))
    expect(upsertAbsenceRange).toHaveBeenCalledWith(client, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      from: '2026-12-07',
      to: '2026-12-08',
      absenceType: 'sick',
      hoursPerDay: undefined,
      notes: 'Feber',
      stillOnTime: expect.any(Function),
      // The write names its claim: the database lets it through only while the claim is the request's.
      reportClaim: { reportId: REQUEST_ID, claimedAt: CLAIMED_AT },
    })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve', { p_claimed_at: CLAIMED_AT }))
  })

  it('writes the days only within a minute of asking for the claim', async () => {
    const now = vi.spyOn(performance, 'now')
    try {
      now.mockReturnValue(1_000)
      service.enqueue({ data: claimed })
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: true, data: { count: 2, hours_per_day: 8, days: [], skipped_weekend_dates: [] } })
      service.enqueue({ data: { ...claimed, status: 'approved' } })
      await decideAbsenceRequest(client, serviceClient, args('approve'))
      const stillOnTime = vi.mocked(upsertAbsenceRange).mock.calls[0][1].stillOnTime!
      now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS - 1)
      expect(stillOnTime()).toBe(true)
      now.mockReturnValue(1_000 + APPROVAL_WRITE_WINDOW_MS)
      expect(stillOnTime()).toBe(false)
    } finally {
      now.mockRestore()
    }
  })

  it('a write stopped past that minute releases the claim, writes no day and says the approval timed out', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: false, code: 'ABSENCE_WRITE_TOO_LATE' })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_APPROVAL_TIMED_OUT' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('a write whose answer was lost approves the request when the database says its days are in the calendar', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({
      ok: false,
      code: 'INTERNAL_ERROR',
      details: { message: 'TypeError: fetch failed' },
    })
    service.enqueue({
      data: null,
      error: { message: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED: the reported days are in the calendar; approve the request' },
    })
    service.enqueue({ data: { ...claimed, status: 'approved' } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve', 'Krya på dig'))
    // Both weekdays of the range.
    expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'approved', days_registered: 2 } })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(3, ...step('approve', { p_claimed_at: CLAIMED_AT, p_note: 'Krya på dig' }))
  })

  it('a write whose answer was lost and that left no day releases the claim and answers the failure', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR', details: { message: 'TypeError: fetch failed' } })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('a write the database refused because the claim is no longer this one releases it and answers IN_PROGRESS', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: false, code: 'ABSENCE_CLAIM_LOST' })
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: the claim is no longer this one' } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS' })
    // The release asks for this claim only; the database refuses it when the request is someone else's now.
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  it('answers EMPLOYEE_ABSENCE_REQUEST_OWN to the person who reported the absence, and writes no day', async () => {
    service.enqueue({
      data: null,
      error: { message: 'EMPLOYEE_ABSENCE_REQUEST_OWN: the person who reported the absence does not decide it' },
    })
    expect(await decideAbsenceRequest(client, serviceClient, args('approve'))).toEqual({
      ok: false,
      code: 'EMPLOYEE_ABSENCE_REQUEST_OWN',
    })
    expect(upsertAbsenceRange).not.toHaveBeenCalled()
  })

  it('race: the employee withdrew first, so the claim is refused and no day is written', async () => {
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: the request is already withdrawn' } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' })
    expect(upsertAbsenceRange).not.toHaveBeenCalled()
  })

  it('race: a colleague rejected first, so the claim is refused and no day is written', async () => {
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: the request is already rejected' } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED' })
    expect(upsertAbsenceRange).not.toHaveBeenCalled()
  })

  it('race: a reject while a colleague is approving is refused, so the approval keeps its days', async () => {
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: the request is being approved' } })
    const result = await decideAbsenceRequest(client, serviceClient, args('reject'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS' })
  })

  it('a calendar refusal releases the claim, so the request waits again with no days, and comes back as it is', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-1' },
    })
    service.enqueue({ data: { ...claimed, status: 'pending', decided_at: null } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toEqual({
      ok: false,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-1' },
    })
    expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('release', { p_claimed_at: CLAIMED_AT }))
    expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
  })

  describe('a claim that took over a lapsed one', () => {
    const takenOver = { ...claimed, took_over: true }
    const refusal = {
      ok: false as const,
      code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
      details: { salary_run_id: 'run-1' },
    }
    const day = (absence_date: string) => ({ id: `day-${absence_date}`, absence_date, absence_type: 'sick', hours: 8 })
    const employee = { id: EMPLOYEE_ID, hours_per_week: 40, workdays_per_week: 5 }

    it('is never released: with every day of the request in the calendar it approves', async () => {
      service.enqueue({ data: takenOver })
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(refusal)
      // No reported hours: the employee's schedule says how many a day holds.
      mock.enqueue({ data: employee })
      mock.enqueue({ data: employee })
      mock.enqueue({ data: [day('2026-12-07'), day('2026-12-08')] })
      service.enqueue({ data: { ...takenOver, status: 'approved' } })
      const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'approved', days_registered: 2 } })
      expect(service.supabase.rpc).toHaveBeenCalledTimes(2)
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(2, ...step('approve', { p_claimed_at: CLAIMED_AT }))
      // The days are read on the member session, this employee and type only.
      const filters = mock.findCalls('salary_absence_days', 'eq')
      expect(filters).toContainEqual(['company_id', COMPANY_ID])
      expect(filters).toContainEqual(['employee_id', EMPLOYEE_ID])
      expect(filters).toContainEqual(['absence_type', 'sick'])
    })

    it('is never released: with a day missing it stays approving and answers the refusal', async () => {
      service.enqueue({ data: takenOver })
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(refusal)
      mock.enqueue({ data: employee })
      mock.enqueue({ data: employee })
      mock.enqueue({ data: [day('2026-12-07')] })
      const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
      expect(result).toEqual(refusal)
      expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
      expect(service.supabase.rpc).toHaveBeenNthCalledWith(1, ...step('claim'))
    })

    it('whose write the database refused because its claim is gone is left to whoever holds the request now', async () => {
      service.enqueue({ data: takenOver })
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: false, code: 'ABSENCE_CLAIM_LOST' })
      const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS' })
      // Neither released nor approved on the strength of days someone else may have written.
      expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
      expect(mock.supabase.from).not.toHaveBeenCalled()
    })

    it('registers the days and approves as any claim when its write goes through', async () => {
      service.enqueue({ data: takenOver })
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: true, data: { count: 2, hours_per_day: 8, days: [], skipped_weekend_dates: [] } })
      service.enqueue({ data: { ...takenOver, status: 'approved' } })
      const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'approved', days_registered: 2 } })
      expect(mock.supabase.from).not.toHaveBeenCalled()
    })

    it('with reported hours, approves when every day carries them', async () => {
      service.enqueue({ data: { ...takenOver, hours_per_day: 4 } })
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(refusal)
      mock.enqueue({ data: employee })
      mock.enqueue({ data: [{ ...day('2026-12-07'), hours: 4 }, { ...day('2026-12-08'), hours: 4 }] })
      service.enqueue({ data: { ...takenOver, hours_per_day: 4, status: 'approved' } })
      const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'approved', days_registered: 2 } })
    })

    it('with reported hours the days there do not carry, keeps the days, stays approving and says so', async () => {
      service.enqueue({ data: { ...takenOver, hours_per_day: 4 } })
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(refusal)
      mock.enqueue({ data: employee })
      mock.enqueue({ data: [{ ...day('2026-12-07'), hours: 4 }, day('2026-12-08')] })
      const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
      expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_KEPT' })
      expect(service.supabase.rpc).toHaveBeenCalledTimes(1)
    })

    it('without reported hours, approves whole scheduled days and keeps any other, also past its minute', async () => {
      for (const failure of [refusal, { ok: false as const, code: 'ABSENCE_WRITE_TOO_LATE' }]) {
        // Eight hours over two workdays: a scheduled day is four.
        const partTime = { ...employee, hours_per_week: 8, workdays_per_week: 2 }
        service.enqueue({ data: takenOver })
        vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(failure)
        mock.enqueue({ data: partTime })
        mock.enqueue({ data: partTime })
        mock.enqueue({ data: [{ ...day('2026-12-07'), hours: '4.00' }, { ...day('2026-12-08'), hours: '4.00' }] })
        service.enqueue({ data: { ...takenOver, status: 'approved' } })
        expect(await decideAbsenceRequest(client, serviceClient, args('approve'))).toEqual({
          ok: true,
          data: { id: REQUEST_ID, status: 'approved', days_registered: 2 },
        })

        service.enqueue({ data: takenOver })
        vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(failure)
        mock.enqueue({ data: partTime })
        mock.enqueue({ data: partTime })
        mock.enqueue({ data: [{ ...day('2026-12-07'), hours: '2.00' }, { ...day('2026-12-08'), hours: '4.00' }] })
        expect(await decideAbsenceRequest(client, serviceClient, args('approve'))).toEqual({
          ok: false,
          code: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_KEPT',
        })
      }
    })

    it('a reject the database refuses because days of the report are in the calendar answers DAYS_REGISTERED', async () => {
      service.enqueue({
        data: null,
        error: { message: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED: days of the request are in the calendar' },
      })
      const result = await decideAbsenceRequest(client, serviceClient, args('reject'))
      expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED' })
      expect(service.supabase.rpc).toHaveBeenCalledWith(...step('reject'))
      expect(upsertAbsenceRange).not.toHaveBeenCalled()
    })

    it('a reject the database lets through for a taken-over report with no days comes back rejected', async () => {
      service.enqueue({ data: { ...takenOver, status: 'rejected' } })
      const result = await decideAbsenceRequest(client, serviceClient, args('reject'))
      expect(result).toEqual({ ok: true, data: { id: REQUEST_ID, status: 'rejected', days_registered: 0 } })
    })
  })

  it('answers EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS when the claim lapsed and another approver took it', async () => {
    service.enqueue({ data: claimed })
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: true, data: { count: 2, hours_per_day: 8, days: [], skipped_weekend_dates: [] } })
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS: the claim is no longer this one' } })
    const result = await decideAbsenceRequest(client, serviceClient, args('approve'))
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_ABSENCE_REQUEST_IN_PROGRESS' })
  })

  it('answers EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND outside the company, and FORBIDDEN for a person who does not write there', async () => {
    service.enqueue({ data: null, error: { message: 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND: request x not found' } })
    expect(await decideAbsenceRequest(client, serviceClient, args('approve'))).toEqual({
      ok: false,
      code: 'EMPLOYEE_ABSENCE_REQUEST_NOT_FOUND',
    })
    service.enqueue({ data: null, error: { message: 'FORBIDDEN: no write access to company x' } })
    expect(await decideAbsenceRequest(client, serviceClient, args('reject'))).toEqual({ ok: false, code: 'FORBIDDEN' })
  })
})

describe('checkRequestedDays', () => {
  const EMPLOYEE_ROW = { id: EMPLOYEE_ID, hours_per_week: 40, workdays_per_week: 5 }
  const LOCKED = { ok: false as const, code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN', details: { salary_run_id: 'run-1' } }
  const day = (absence_date: string, hours = 8) => ({ absence_date, absence_type: 'sick', hours, notes: null })
  const WRITTEN = { ok: true, data: { kept: false } }
  const KEPT = { ok: true, data: { kept: true } }
  const ask = (request: Record<string, unknown> = {}) => checkRequestedDays(client, COMPANY_ID, { ...row, ...request } as never)
  /** A write the calendar refuses, and the days the request is then compared with. */
  const refusedOver = (rows: unknown[]) => {
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(LOCKED)
    mock.enqueue({ data: EMPLOYEE_ROW })
    mock.enqueue({ data: rows })
  }

  it("asks the approval's own write, which writes nothing here, whether the calendar takes the days", async () => {
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: true, data: { count: 2, hours_per_day: 8, days: [], skipped_weekend_dates: [] } })
    expect(await ask()).toEqual(WRITTEN)
    expect(upsertAbsenceRange).toHaveBeenCalledTimes(1)
    expect(upsertAbsenceRange).toHaveBeenCalledWith(client, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      from: '2026-12-07',
      to: '2026-12-08',
      absenceType: 'sick',
      hoursPerDay: undefined,
      notes: 'Feber',
      dryRun: true,
    })
  })

  it('answers what the calendar refuses, with the run it names', async () => {
    for (const days of [[], [day('2026-12-07')], [day('2026-12-07'), day('2026-12-08', 4)]]) {
      refusedOver(days)
      expect(await ask({ hours_per_day: 8 })).toEqual(LOCKED)
      expect(upsertAbsenceRange).toHaveBeenLastCalledWith(client, expect.objectContaining({ hoursPerDay: 8, dryRun: true }))
    }
  })

  it('says of locked days that are all registered as they are reported that the calendar keeps them: such a request is approved', async () => {
    refusedOver([day('2026-12-07'), day('2026-12-08')])
    expect(await ask({ hours_per_day: 8 })).toEqual(KEPT)
  })

  it('takes a lock that could not be read for no answer', async () => {
    for (const status of ['pending', 'approving']) {
      vi.mocked(upsertAbsenceRange).mockResolvedValueOnce({ ok: false, code: 'INTERNAL_ERROR' })
      expect(await ask({ hours_per_day: 8, status })).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    }
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('refuses a request without hours whatever the days hold: the database sends it back to wait', async () => {
    vi.mocked(upsertAbsenceRange).mockResolvedValueOnce(LOCKED)
    expect(await ask()).toEqual(LOCKED)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('never refuses an approval that has stalled: until it is approved again it cannot be rejected', async () => {
    // Without hours, the employee's schedule is read before the days are compared.
    mock.enqueue({ data: EMPLOYEE_ROW })
    refusedOver([day('2026-12-07')])
    expect(await ask({ status: 'approving' })).toEqual(WRITTEN)
    mock.enqueue({ data: EMPLOYEE_ROW })
    refusedOver([day('2026-12-07'), day('2026-12-08')])
    expect(await ask({ status: 'approving' })).toEqual(KEPT)
  })
})

describe('decisionRefusalCode', () => {
  it('reads the code the database names, and anything else as INTERNAL_ERROR', () => {
    expect(decisionRefusalCode({ message: 'EMPLOYEE_ABSENCE_REQUEST_DECIDED: x' })).toBe('EMPLOYEE_ABSENCE_REQUEST_DECIDED')
    expect(decisionRefusalCode({ message: 'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED: x' })).toBe(
      'EMPLOYEE_ABSENCE_REQUEST_DAYS_REGISTERED',
    )
    expect(decisionRefusalCode({ message: 'EMPLOYEE_ABSENCE_REQUEST_OWN: x' })).toBe('EMPLOYEE_ABSENCE_REQUEST_OWN')
    expect(decisionRefusalCode({ message: 'connection reset' })).toBe('INTERNAL_ERROR')
    expect(decisionRefusalCode(null)).toBe('INTERNAL_ERROR')
  })
})
