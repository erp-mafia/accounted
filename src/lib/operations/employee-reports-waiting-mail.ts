/**
 * The morning mail that tells a company's owners and admins that employees
 * have sent in something new for approval through their own login: expenses
 * with a receipt (approved on Utlägg), and absence, worked time and pay
 * additions (approved on Löner). Until this, a report waited until someone
 * happened to open the page.
 *
 * One run each working day. A company is mailed only when something has come
 * in since the last working day's run, and the mail then says everything
 * that waits, by kind. So nobody is mailed about the same old report day
 * after day, and nothing is kept to know what was said: the window is read
 * off the calendar and the job's own schedule, never off when a run happened
 * to start, so a run that starts late neither skips a report nor announces
 * one twice. A day the job did not run leaves that day's reports
 * unannounced; they still wait on their pages.
 *
 * A person who has switched their mail off (notification_settings
 * .email_enabled false) gets none. Archived companies get none.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingTableError } from '@/lib/bookkeeping/business-event-link'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { OPEN_EXPENSE_REPORT_STATUSES } from '@/lib/documents/expense-report-hold'
import type { EmployeeReportsWaiting } from '@/lib/email/employee-reports-waiting-templates'
import { sendEmployeeReportsWaitingMail } from '@/lib/email/send-employee-reports-waiting'
import type { Logger } from '@/lib/logger'
import { resolveCompanyAdminRecipients } from '@/lib/notifications/member-email'
import { isWorkday } from '@/lib/salary/late-days'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

export interface EmployeeReportsWaitingMailSummary {
  /** Why nothing was done at all. */
  skipped?: 'not_a_workday'
  /** Companies with something new since the last run. */
  companies: number
  mails_sent: number
  mails_failed: number
  failed_companies: number
}

/** A report of the payroll kinds waits while it is pending or being approved. */
const WAITING_FOR_THE_EMPLOYER = ['pending', 'approving'] as const

/** The four kinds an employee sends in, each in its own table with the same waiting statuses. */
const KINDS: ReadonlyArray<{ key: keyof EmployeeReportsWaiting; table: string; statuses: readonly string[] }> = [
  { key: 'expenses', table: 'employee_expense_reports', statuses: OPEN_EXPENSE_REPORT_STATUSES },
  { key: 'absence', table: 'employee_absence_requests', statuses: WAITING_FOR_THE_EMPLOYER },
  { key: 'workedHours', table: 'employee_worked_hours_reports', statuses: WAITING_FOR_THE_EMPLOYER },
  { key: 'payInputs', table: 'employee_pay_input_reports', statuses: WAITING_FOR_THE_EMPLOYER },
]

const MS_PER_DAY = 24 * 60 * 60 * 1000
/** Never further back than this, whatever the calendar holds. */
const LONGEST_WINDOW_DAYS = 14

/** When the job is scheduled, in UTC: the same time vercel.json and the Docker crontab hold (a test keeps them together). */
export const EMPLOYEE_REPORTS_MAIL_AT_UTC = { hour: 6, minute: 40 } as const
/** A run that starts this little before its time still is that time's run. */
const EARLY_MS = 10 * 60 * 1000

/** The scheduled moment the run at `now` is the run of: today's, or yesterday's for a run before it. */
export function scheduledRun(now: Date): Date {
  const { hour, minute } = EMPLOYEE_REPORTS_MAIL_AT_UTC
  // The schedule is a UTC clock time (cron), so the moment is counted in whole UTC days of the clock itself.
  // No calendar day is read here: the day the run belongs to is asked of todayIsoStockholm, of this moment.
  const startOfUtcDay = Math.floor(now.getTime() / MS_PER_DAY) * MS_PER_DAY
  const today = startOfUtcDay + (hour * 60 + minute) * 60 * 1000
  return new Date(now.getTime() >= today - EARLY_MS ? today : today - MS_PER_DAY)
}

/**
 * The reports that are new to this run: made after the scheduled moment of
 * the last working day's run, up to the scheduled moment of this one. One
 * made after that, while this run was starting, is new to the next.
 */
export function newWindow(now: Date): { after: number; upTo: number } {
  const run = scheduledRun(now)
  const day = todayIsoStockholm(run)
  let days = 1
  while (days < LONGEST_WINDOW_DAYS && !isWorkday(addDaysIso(day, -days))) days += 1
  return { after: run.getTime() - days * MS_PER_DAY, upTo: run.getTime() }
}

interface WaitingRow {
  company_id: string
  created_at: string
}

/** Every waiting report of a kind, across companies. A table the database does not have yet holds none. */
async function waitingRows(supabase: SupabaseClient, kind: (typeof KINDS)[number]): Promise<WaitingRow[]> {
  try {
    return await fetchAllRows<WaitingRow>(({ from, to }) =>
      supabase
        .from(kind.table)
        .select('company_id, created_at')
        .in('status', [...kind.statuses])
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
  } catch (err) {
    if (isMissingTableError(err as { code?: string; message?: string })) return []
    throw err
  }
}

const nothingWaiting = (): EmployeeReportsWaiting => ({ expenses: 0, absence: 0, workedHours: 0, payInputs: 0 })

export async function runEmployeeReportsWaitingMail(
  supabase: SupabaseClient,
  log: Pick<Logger, 'info' | 'warn' | 'error'>,
  now: Date = new Date(),
): Promise<EmployeeReportsWaitingMailSummary> {
  const summary: EmployeeReportsWaitingMailSummary = { companies: 0, mails_sent: 0, mails_failed: 0, failed_companies: 0 }
  // The day the run belongs to is its scheduled moment's, whenever it actually started.
  const day = todayIsoStockholm(scheduledRun(now))
  if (!isWorkday(day)) return { ...summary, skipped: 'not_a_workday' }
  const { after, upTo } = newWindow(now)

  const byCompany = new Map<string, { waiting: EmployeeReportsWaiting; newCount: number }>()
  for (const kind of KINDS) {
    for (const row of await waitingRows(supabase, kind)) {
      const company = byCompany.get(row.company_id) ?? { waiting: nothingWaiting(), newCount: 0 }
      company.waiting[kind.key] += 1
      const made = Date.parse(row.created_at)
      if (made > after && made <= upTo) company.newCount += 1
      byCompany.set(row.company_id, company)
    }
  }

  for (const [companyId, { waiting, newCount }] of byCompany) {
    // Nothing new since the last mail: the same reports are not announced twice.
    if (newCount === 0) continue
    summary.companies += 1
    try {
      const { data: company, error } = await supabase.from('companies').select('name, archived_at').eq('id', companyId).maybeSingle()
      if (error) throw error
      const row = company as { name: string | null; archived_at: string | null } | null
      if (!row || row.archived_at) continue

      const admins = await resolveCompanyAdminRecipients(supabase, companyId)
      if (admins.length === 0) continue
      const { data: settings, error: settingsError } = await supabase
        .from('notification_settings')
        .select('user_id, email_enabled')
        .in('user_id', admins.map((admin) => admin.userId))
      if (settingsError) throw settingsError
      const mailOff = new Set(
        ((settings ?? []) as Array<{ user_id: string; email_enabled: boolean | null }>).filter((s) => s.email_enabled === false).map((s) => s.user_id),
      )
      const recipients = [...new Set(admins.filter((admin) => !mailOff.has(admin.userId)).map((admin) => admin.email))]

      const sent = await sendEmployeeReportsWaitingMail({ companyId, companyName: row.name?.trim() || '', recipients, waiting, newCount, day, log })
      summary.mails_sent += sent.sent
      summary.mails_failed += sent.failed
    } catch (err) {
      summary.failed_companies += 1
      log.error('employee reports mail failed for a company', err as Error, { company_id: companyId })
    }
  }
  return summary
}
