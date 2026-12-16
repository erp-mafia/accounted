/**
 * The morning mail that asks an employee whether they are back, the first
 * working day after their sick or vab report ended. The employee's page asks
 * the same question (app/anstalld), but only of someone who opens it: a
 * person who does not is never asked, and their absence quietly ends the day
 * the report did. The mail points them to the page; the answer is given
 * there, behind their own login.
 *
 * Who is asked is the page's own rule (./absence-just-ended.ts): a sick or
 * vab report that stands and has just ended, with nothing reported for the
 * days since (no absence of any kind, no worked time). The mail goes on the
 * first working day after the report's last day and on no later one, so a
 * person is asked once per report and nothing is kept to know they were. A
 * day the job did not run leaves that day's question to the page.
 *
 * Sent to the address of the login the report was made through, while that
 * login is accepted and not revoked. Archived companies get none.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { sendEmployeeBackQuestionMail } from '@/lib/email/send-employee-back-question'
import type { Logger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { absenceJustEnded, ASKED_DAYS_BACK, workdaysBetween } from './absence-just-ended'
import { isWorkday } from './workday'

export interface AbsenceBackQuestionMailSummary {
  /** Why nothing was done at all. */
  skipped?: 'not_a_workday'
  /** People whose report ended on the last working day, with nothing reported since. */
  asked: number
  mails_sent: number
  mails_failed: number
}

/** A report that still says something: waiting, being approved or approved. */
const STANDING = ['pending', 'approving', 'approved'] as const

interface AbsenceRow {
  id: string
  company_id: string
  employee_id: string
  login_id: string
  absence_type: string
  date_from: string
  date_to: string
  status: string
}

interface WorkedRow {
  company_id: string
  employee_id: string
  work_date: string
}

/** A table the database does not have yet holds nothing. */
async function rowsOrNone<T>(read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read()
  } catch (err) {
    if (isMissingTableError(err as { code?: string; message?: string })) return []
    throw err
  }
}

const personOf = (row: { company_id: string; employee_id: string }) => `${row.company_id}:${row.employee_id}`

export async function runAbsenceBackQuestionMail(
  supabase: SupabaseClient,
  log: Pick<Logger, 'info' | 'warn' | 'error'>,
  now: Date = new Date(),
): Promise<AbsenceBackQuestionMailSummary> {
  const summary: AbsenceBackQuestionMailSummary = { asked: 0, mails_sent: 0, mails_failed: 0 }
  const today = todayIsoStockholm(now)
  if (!isWorkday(today)) return { ...summary, skipped: 'not_a_workday' }
  // Everything the rule reads lies within its own look-back.
  const earliest = addDaysIso(today, -ASKED_DAYS_BACK)

  const [absences, worked] = await Promise.all([
    rowsOrNone(() =>
      fetchAllRows<AbsenceRow>(({ from, to }) =>
        supabase
          .from('employee_absence_requests')
          .select('id, company_id, employee_id, login_id, absence_type, date_from, date_to, status')
          .in('status', [...STANDING])
          .gte('date_to', earliest)
          .order('date_to', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ),
    rowsOrNone(() =>
      fetchAllRows<WorkedRow>(({ from, to }) =>
        supabase
          .from('employee_worked_hours_reports')
          .select('company_id, employee_id, work_date')
          .in('status', [...STANDING])
          .gte('work_date', earliest)
          .order('work_date', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ),
  ])

  const absencesOf = new Map<string, AbsenceRow[]>()
  for (const row of absences) absencesOf.set(personOf(row), [...(absencesOf.get(personOf(row)) ?? []), row])
  const workedOf = new Map<string, string[]>()
  for (const row of worked) workedOf.set(personOf(row), [...(workedOf.get(personOf(row)) ?? []), row.work_date])

  // The page asks for a few working days; the mail goes on the first of them only.
  const toAsk: AbsenceRow[] = []
  for (const [person, reports] of absencesOf) {
    const ended = absenceJustEnded(reports, today, workedOf.get(person) ?? [])
    if (ended && workdaysBetween(ended.date_to, today) === 0) toAsk.push(ended)
  }
  summary.asked = toAsk.length
  if (toAsk.length === 0) return summary

  const [logins, companies] = await Promise.all([
    supabase.from('employee_logins').select('id, email, accepted_at, revoked_at').in('id', [...new Set(toAsk.map((row) => row.login_id))]),
    supabase.from('companies').select('id, name, archived_at').in('id', [...new Set(toAsk.map((row) => row.company_id))]),
  ])
  if (logins.error) throw logins.error
  if (companies.error) throw companies.error
  const addressOf = new Map<string, string>()
  for (const login of (logins.data ?? []) as Array<{ id: string; email: string | null; accepted_at: string | null; revoked_at: string | null }>) {
    if (login.accepted_at && !login.revoked_at && login.email) addressOf.set(login.id, login.email)
  }
  const nameOf = new Map<string, string>()
  for (const company of (companies.data ?? []) as Array<{ id: string; name: string | null; archived_at: string | null }>) {
    if (!company.archived_at) nameOf.set(company.id, company.name?.trim() || '')
  }

  for (const row of toAsk) {
    const to = addressOf.get(row.login_id)
    const companyName = nameOf.get(row.company_id)
    // No live login to write to, or a company that is archived: the page still asks whoever opens it.
    if (!to || companyName === undefined) continue
    const sent = await sendEmployeeBackQuestionMail({
      companyId: row.company_id,
      companyName,
      to,
      requestId: row.id,
      lastDay: row.date_to,
      day: today,
      log,
    })
    if (sent.emailSent) summary.mails_sent += 1
    else summary.mails_failed += 1
  }
  return summary
}
