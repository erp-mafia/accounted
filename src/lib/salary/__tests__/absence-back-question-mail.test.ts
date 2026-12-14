/**
 * The morning mail that asks whether a person is back: sent on the first
 * working day after a sick or vab report ended, by the page's own rule, to
 * the login the report was made through.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const sendMock = vi.fn()
vi.mock('@/lib/email/send-employee-back-question', () => ({
  sendEmployeeBackQuestionMail: (...args: unknown[]) => sendMock(...args),
}))

import { runAbsenceBackQuestionMail } from '../absence-back-question-mail'
import { absenceJustEnded, workdaysBetween } from '../absence-just-ended'
import { isWorkday } from '../workday'

const mock = createQueuedMockSupabase()
const client = mock.supabase as unknown as SupabaseClient
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

/** Monday 14 December 2026, 06:35 in Stockholm. */
const MONDAY = new Date('2026-12-14T05:35:00Z')
const absence = (over: Record<string, unknown> = {}) => ({
  id: 'req-1',
  company_id: 'c1',
  employee_id: 'e1',
  login_id: 'login-1',
  absence_type: 'sick',
  date_from: '2026-12-11',
  date_to: '2026-12-11',
  status: 'approved',
  ...over,
})
const login = (over: Record<string, unknown> = {}) => ({ id: 'login-1', email: 'anna@example.se', accepted_at: '2026-12-01T10:00:00Z', revoked_at: null, ...over })
/** The two reads every run starts with (absence, then worked time), and the two that follow when someone is asked. */
const reads = (absences: unknown[], worked: unknown[] = []) => {
  mock.enqueue({ data: absences })
  mock.enqueue({ data: worked })
}
const people = (logins: unknown[] = [login()], companies: unknown[] = [{ id: 'c1', name: 'Bolaget AB', archived_at: null }]) => {
  mock.enqueue({ data: logins })
  mock.enqueue({ data: companies })
}
const run = (now = MONDAY) => runAbsenceBackQuestionMail(client, log, now)

describe('the rule, as the server reads it', () => {
  it('counts the working days strictly between two days, and no day nobody works', () => {
    expect(workdaysBetween('2026-12-11', '2026-12-14')).toBe(0)
    expect(workdaysBetween('2026-12-10', '2026-12-14')).toBe(1)
    expect(workdaysBetween('2026-12-23', '2026-12-28')).toBe(0)
    expect(isWorkday('2026-12-24')).toBe(false)
    expect(isWorkday('2026-12-14')).toBe(true)
  })

  it('keeps the type of the report it was given', () => {
    const report = absence()
    expect(absenceJustEnded([report], '2026-12-14')).toBe(report)
  })
})

describe('runAbsenceBackQuestionMail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.reset()
    sendMock.mockResolvedValue({ emailSent: true })
  })

  it('does nothing on a weekend or a public holiday', async () => {
    expect(await run(new Date('2026-12-19T05:35:00Z'))).toEqual({ skipped: 'not_a_workday', asked: 0, mails_sent: 0, mails_failed: 0 })
    expect(await run(new Date('2026-12-25T05:35:00Z'))).toMatchObject({ skipped: 'not_a_workday' })
    expect(client.from).not.toHaveBeenCalled()
  })

  it("asks the person whose sick report ended on the last working day, at their login's address", async () => {
    reads([absence()])
    people()
    expect(await run()).toEqual({ asked: 1, mails_sent: 1, mails_failed: 0 })
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0][0]).toMatchObject({
      companyId: 'c1',
      companyName: 'Bolaget AB',
      to: 'anna@example.se',
      requestId: 'req-1',
      lastDay: '2026-12-11',
      day: '2026-12-14',
    })
    // Only reports that still stand, within the rule's own look-back.
    expect(mock.findCalls('employee_absence_requests', 'in')).toEqual([['status', ['pending', 'approving', 'approved']]])
    expect(mock.findCalls('employee_absence_requests', 'gte')).toEqual([['date_to', '2026-11-30']])
    expect(mock.findCalls('employee_worked_hours_reports', 'gte')).toEqual([['work_date', '2026-11-30']])
  })

  it('asks after a vab report too, and after Christmas on the first working day', async () => {
    reads([absence({ absence_type: 'vab', date_from: '2026-12-23', date_to: '2026-12-23' })])
    people()
    expect(await run(new Date('2026-12-28T05:35:00Z'))).toMatchObject({ asked: 1, mails_sent: 1 })
    expect(sendMock.mock.calls[0][0]).toMatchObject({ lastDay: '2026-12-23', day: '2026-12-28' })
  })

  it('asks once: on the second working day after, the page asks but no mail goes', async () => {
    reads([absence({ date_from: '2026-12-10', date_to: '2026-12-10' })])
    expect(await run()).toEqual({ asked: 0, mails_sent: 0, mails_failed: 0 })
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('asks nobody whose days since are accounted for: another absence, worked time, or a report that covers today', async () => {
    reads([absence(), absence({ id: 'req-2', absence_type: 'vacation', date_from: '2026-12-14', date_to: '2026-12-18' })])
    expect((await run()).asked).toBe(0)
    reads([absence()], [{ company_id: 'c1', employee_id: 'e1', work_date: '2026-12-14' }])
    expect((await run()).asked).toBe(0)
    reads([absence({ date_to: '2026-12-14' })])
    expect((await run()).asked).toBe(0)
    // Parental leave that ended is not asked about.
    reads([absence({ absence_type: 'parental' })])
    expect((await run()).asked).toBe(0)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it("keeps people apart: one person's worked time says nothing about another's", async () => {
    reads(
      [absence(), absence({ id: 'req-2', employee_id: 'e2', login_id: 'login-2' })],
      [{ company_id: 'c1', employee_id: 'e2', work_date: '2026-12-14' }],
    )
    people([login(), login({ id: 'login-2', email: 'erik@example.se' })])
    expect(await run()).toMatchObject({ asked: 1, mails_sent: 1 })
    expect(sendMock.mock.calls[0][0].to).toBe('anna@example.se')
  })

  it('writes to no login that is revoked or never accepted, and to nobody in an archived company', async () => {
    reads([absence()])
    people([login({ revoked_at: '2026-12-12T10:00:00Z' })])
    expect(await run()).toEqual({ asked: 1, mails_sent: 0, mails_failed: 0 })
    reads([absence()])
    people([login({ accepted_at: null })])
    expect((await run()).mails_sent).toBe(0)
    reads([absence()])
    people([login()], [{ id: 'c1', name: 'Bolaget AB', archived_at: '2026-12-01T00:00:00Z' }])
    expect((await run()).mails_sent).toBe(0)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('counts a mail that could not be sent, and reads a table the database does not have yet as empty', async () => {
    reads([absence()])
    people()
    sendMock.mockResolvedValueOnce({ emailSent: false })
    expect(await run()).toEqual({ asked: 1, mails_sent: 0, mails_failed: 1 })

    mock.enqueue({ data: null, error: { code: '42P01', message: 'relation "employee_absence_requests" does not exist' } })
    mock.enqueue({ data: [] })
    expect(await run()).toEqual({ asked: 0, mails_sent: 0, mails_failed: 0 })
  })
})
