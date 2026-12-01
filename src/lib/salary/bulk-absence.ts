/**
 * One absence on many days of the salary calendar (its bulk dialog). The
 * route registers one day per request, so a day it refuses is left out and
 * the run goes on with the next: the 24-hour cap (ABSENCE_HOURS_CONFLICT)
 * and a register refusal (a salary run has already read the date) are about
 * that day only, and each keeps its own reason.
 *
 * A switch of the active company in another tab is not about the day. The
 * door refuses the write (ACTIVE_COMPANY_CHANGED, from withRouteContext or
 * from the tab guard before the request leaves the tab), and it refuses every
 * day left the same way. The run stops there: the days before it are
 * registered, that day and the rest are not, and the tab guard is asked to
 * check which company is active.
 *
 * Client-safe: no server imports. The dialog passes the request.
 */
import { ACTIVE_COMPANY_CHANGED, noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { getErrorMessage } from '@/lib/errors/get-error-message'

/** The absence route's answer for one day. */
export interface AbsenceDayAnswer {
  ok: boolean
  status: number
  /** The answer's JSON, or null when it had none. */
  body: unknown
}

/** A day the route refused while the run went on, and why. */
export type SkippedAbsenceDay =
  /** Worked time and absence on the day would have passed 24 hours. */
  | { date: string; reason: 'hours_cap' }
  /** Refused for another reason (a salary run has already read the date), in the route's own words. */
  | { date: string; reason: 'refused'; message: string }

export type BulkAbsenceRun =
  /** Every day was sent: all but `skipped` are registered. */
  | { stopped: false; skipped: SkippedAbsenceDay[] }
  /**
   * The run stopped at dates[at]: that day and every day after it are not
   * registered, and of the days before it all but `skipped` are
   * (`registered`). `answer` is the refusal it stopped at, when it was not a
   * company switch.
   */
  | { stopped: true; cause: 'company_changed'; at: number; registered: number; skipped: SkippedAbsenceDay[] }
  | { stopped: true; cause: 'error'; at: number; registered: number; skipped: SkippedAbsenceDay[]; answer: AbsenceDayAnswer }

/** The code of a refusal: the route's own are flat ({ error, code }), the door's are the envelope ({ error: { code } }). */
function refusalCode(body: unknown): unknown {
  if (!body || typeof body !== 'object') return undefined
  const { code, error } = body as { code?: unknown; error?: unknown }
  if (code !== undefined) return code
  return error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
}

/**
 * The days refused for a reason other than the 24-hour cap, once per wording
 * with the days it covers, in the order they were sent. A register refusal
 * names its own run and day; one that names no day (the run is no draft)
 * reads the same for every day it refused.
 */
export function refusalsByMessage(skipped: readonly SkippedAbsenceDay[]): Array<{ message: string; dates: string[] }> {
  const groups = new Map<string, string[]>()
  for (const day of skipped) {
    if (day.reason !== 'refused') continue
    groups.set(day.message, [...(groups.get(day.message) ?? []), day.date])
  }
  return [...groups].map(([message, dates]) => ({ message, dates }))
}

export async function registerAbsenceDays(
  dates: readonly string[],
  post: (date: string) => Promise<AbsenceDayAnswer>,
): Promise<BulkAbsenceRun> {
  const skipped: SkippedAbsenceDay[] = []
  for (const [at, date] of dates.entries()) {
    const answer = await post(date)
    if (answer.ok) continue
    const code = refusalCode(answer.body)
    if (code === ACTIVE_COMPANY_CHANGED) {
      noteActiveCompanyChanged(code)
      return { stopped: true, cause: 'company_changed', at, registered: at - skipped.length, skipped }
    }
    if (answer.status !== 409) {
      return { stopped: true, cause: 'error', at, registered: at - skipped.length, skipped, answer }
    }
    skipped.push(
      code === 'ABSENCE_HOURS_CONFLICT'
        ? { date, reason: 'hours_cap' }
        : { date, reason: 'refused', message: getErrorMessage(answer.body, { statusCode: answer.status }) },
    )
  }
  return { stopped: false, skipped }
}
