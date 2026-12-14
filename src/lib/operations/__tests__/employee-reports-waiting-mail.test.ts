/**
 * The morning mail about employee reports that wait: who is mailed, and
 * when. A company is mailed only on a working day and only when something
 * came in since the last working day's run; the mail then says everything
 * that waits.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const sendMock = vi.fn()
vi.mock('@/lib/email/send-employee-reports-waiting', () => ({
  sendEmployeeReportsWaitingMail: (...args: unknown[]) => sendMock(...args),
}))
const adminsMock = vi.fn()
vi.mock('@/lib/notifications/member-email', () => ({
  resolveCompanyAdminRecipients: (...args: unknown[]) => adminsMock(...args),
}))

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EMPLOYEE_REPORTS_MAIL_AT_UTC, newWindow, runEmployeeReportsWaitingMail, scheduledRun } from '../employee-reports-waiting-mail'

const mock = createQueuedMockSupabase()
const client = mock.supabase as unknown as SupabaseClient
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

/** Tuesday 15 December 2026, 07:40 in Stockholm. */
const TUESDAY = new Date('2026-12-15T06:40:00Z')
const NEW = '2026-12-14T15:00:00Z'
const OLD = '2026-12-10T09:00:00Z'
const row = (company_id: string, created_at: string) => ({ company_id, created_at })
/** The four reads every run starts with: expenses, absence, worked time, pay additions. */
const waits = (expenses: unknown[] = [], absence: unknown[] = [], workedHours: unknown[] = [], payInputs: unknown[] = []) => {
  for (const rows of [expenses, absence, workedHours, payInputs]) mock.enqueue({ data: rows })
}
const company = (name = 'Bolaget AB', archived_at: string | null = null) => mock.enqueue({ data: { name, archived_at } })
const settings = (rows: unknown[] = []) => mock.enqueue({ data: rows })
const run = (now = TUESDAY) => runEmployeeReportsWaitingMail(client, log, now)

describe('the window a run reads as new', () => {
  const iso = (ms: number) => new Date(ms).toISOString()
  const window = (now: string) => {
    const { after, upTo } = newWindow(new Date(now))
    return [iso(after), iso(upTo)]
  }

  it('runs from the last working day\'s scheduled moment to this one\'s: yesterday, Friday on a Monday, before the holidays after them', () => {
    expect(window('2026-12-15T06:40:00Z')).toEqual(['2026-12-14T06:40:00.000Z', '2026-12-15T06:40:00.000Z'])
    expect(window('2026-12-14T06:40:00Z')).toEqual(['2026-12-11T06:40:00.000Z', '2026-12-14T06:40:00.000Z'])
    // Monday 28 December: the last working day was Wednesday the 23rd.
    expect(window('2026-12-28T06:40:00Z')).toEqual(['2026-12-23T06:40:00.000Z', '2026-12-28T06:40:00.000Z'])
  })

  it('is the same whenever the run actually starts: late, a moment early, or again in the afternoon', () => {
    const scheduled = window('2026-12-15T06:40:00Z')
    expect(window('2026-12-15T06:47:31Z')).toEqual(scheduled)
    expect(window('2026-12-15T06:39:58Z')).toEqual(scheduled)
    expect(window('2026-12-15T15:00:00Z')).toEqual(scheduled)
    // Well before its time it is still yesterday's run.
    expect(scheduledRun(new Date('2026-12-15T02:00:00Z')).toISOString()).toBe('2026-12-14T06:40:00.000Z')
  })

  it('is scheduled at the time the code reads its window from', () => {
    const vercel = JSON.parse(readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8')) as { crons: Array<{ path: string; schedule: string }> }
    const job = vercel.crons.find((cron) => cron.path === '/api/salary/employee-reports/waiting-mail/cron')
    expect(job?.schedule).toBe(`${EMPLOYEE_REPORTS_MAIL_AT_UTC.minute} ${EMPLOYEE_REPORTS_MAIL_AT_UTC.hour} * * 1-5`)
  })
})

describe('runEmployeeReportsWaitingMail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.reset()
    adminsMock.mockResolvedValue([{ userId: 'user-1', email: 'anna@example.se' }])
    sendMock.mockResolvedValue({ sent: 1, failed: 0 })
  })

  it('does nothing on a weekend or a public holiday', async () => {
    expect(await run(new Date('2026-12-19T06:40:00Z'))).toMatchObject({ skipped: 'not_a_workday', companies: 0 })
    expect(await run(new Date('2026-12-24T06:40:00Z'))).toMatchObject({ skipped: 'not_a_workday' })
    expect(client.from).not.toHaveBeenCalled()
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('mails a company that got something new, with everything that waits by kind', async () => {
    waits([row('c1', NEW), row('c1', OLD)], [row('c1', OLD)], [row('c1', NEW), row('c1', NEW)], [])
    company()
    settings()
    expect(await run()).toEqual({ companies: 1, mails_sent: 1, mails_failed: 0, failed_companies: 0 })
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0][0]).toMatchObject({
      companyId: 'c1',
      companyName: 'Bolaget AB',
      recipients: ['anna@example.se'],
      waiting: { expenses: 2, absence: 1, workedHours: 2, payInputs: 0 },
      newCount: 3,
      day: '2026-12-15',
    })
    // Each kind is read across companies by its waiting statuses.
    expect(mock.findCalls('employee_expense_reports', 'in')).toEqual([['status', ['pending', 'approving']]])
    expect(mock.findCalls('employee_absence_requests', 'in')).toEqual([['status', ['pending', 'approving']]])
    expect(mock.findCalls('employee_worked_hours_reports', 'in')).toEqual([['status', ['pending', 'approving']]])
    expect(mock.findCalls('employee_pay_input_reports', 'in')).toEqual([['status', ['pending', 'approving']]])
  })

  it('a report made while the run was starting is new to the next run, never to both', async () => {
    const LATE = new Date('2026-12-15T06:47:00Z')
    const WHILE_STARTING = '2026-12-15T06:44:00Z'
    // Today's late run sees it waiting, but it is not what is new.
    waits([row('c1', WHILE_STARTING)])
    expect(await run(LATE)).toMatchObject({ companies: 0, mails_sent: 0 })
    // Tomorrow's run announces it.
    waits([row('c1', WHILE_STARTING)])
    company()
    settings()
    expect(await run(new Date('2026-12-16T06:41:00Z'))).toMatchObject({ companies: 1, mails_sent: 1 })
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0][0]).toMatchObject({ newCount: 1, day: '2026-12-16' })
  })

  it('mails nobody about reports that were waiting already at the last run', async () => {
    waits([row('c1', OLD)], [row('c1', OLD)])
    expect(await run()).toEqual({ companies: 0, mails_sent: 0, mails_failed: 0, failed_companies: 0 })
    expect(sendMock).not.toHaveBeenCalled()
    expect(adminsMock).not.toHaveBeenCalled()
  })

  it('leaves out a person who has switched their mail off, and sends one mail to an address two admins share', async () => {
    waits([row('c1', NEW)])
    company()
    adminsMock.mockResolvedValue([
      { userId: 'user-1', email: 'anna@example.se' },
      { userId: 'user-2', email: 'erik@example.se' },
      { userId: 'user-3', email: 'anna@example.se' },
    ])
    settings([{ user_id: 'user-2', email_enabled: false }, { user_id: 'user-1', email_enabled: true }])
    await run()
    expect(sendMock.mock.calls[0][0].recipients).toEqual(['anna@example.se'])
    expect(mock.findCalls('notification_settings', 'in')).toEqual([['user_id', ['user-1', 'user-2', 'user-3']]])
  })

  it('mails no archived company and no company without an owner or admin to tell', async () => {
    waits([row('c1', NEW), row('c2', NEW)])
    company('Arkiverat AB', '2026-11-01T00:00:00Z')
    company('Utan admin AB')
    adminsMock.mockResolvedValue([])
    expect(await run()).toMatchObject({ companies: 2, mails_sent: 0, failed_companies: 0 })
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('keeps going past a company whose read fails, and counts it', async () => {
    waits([row('c1', NEW), row('c2', NEW)])
    mock.enqueue({ data: null, error: { message: 'boom' } })
    company('Andra AB')
    settings()
    expect(await run()).toEqual({ companies: 2, mails_sent: 1, mails_failed: 0, failed_companies: 1 })
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0][0].companyId).toBe('c2')
  })

  it('counts what the sender could not send', async () => {
    waits([row('c1', NEW)])
    company()
    settings()
    sendMock.mockResolvedValue({ sent: 0, failed: 1 })
    expect(await run()).toMatchObject({ mails_sent: 0, mails_failed: 1 })
  })

  it('reads a kind whose table the database does not have yet as nothing waiting', async () => {
    mock.enqueue({ data: [row('c1', NEW)] })
    mock.enqueue({ data: null, error: { code: '42P01', message: 'relation "employee_absence_requests" does not exist' } })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [] })
    company()
    settings()
    expect(await run()).toMatchObject({ companies: 1, mails_sent: 1 })
    expect(sendMock.mock.calls[0][0].waiting).toEqual({ expenses: 1, absence: 0, workedHours: 0, payInputs: 0 })
  })
})
