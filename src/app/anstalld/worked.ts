import { parseDecimalInput, roundOre } from '@/lib/money'
import { addDays, minutesOf } from './days'

/**
 * The employee's own worked time as their page holds it, one day per report,
 * and the calls that make and withdraw one:
 * /api/account/employments/[id]/worked-hours, which answers for the signed-in
 * person alone. The employer's side takes the hours as stated; the times of
 * the day are kept beside them for the rules that go by the clock.
 */
export interface WorkedReport {
  id: string
  status: 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'
  decision_note: string | null
  work_date: string
  hours: number
  start_time: string | null
  end_time: string | null
  note: string | null
  created_at: string
}

/**
 * A day as the person fills it in: when they began and ended and how long
 * the break was, from which the hours are counted; or the hours alone, for
 * someone who does not go by the clock. Empty is a day off.
 */
export interface DayDraft {
  start: string
  end: string
  /** Minutes of break; null until the person has said it once. */
  rest: number | null
  hoursOnly: string
}

export const emptyDay = (): DayDraft => ({ start: '', end: '', rest: null, hoursOnly: '' })

/**
 * The hours a filled-in day comes to: the time between start and end less
 * the break (an end before the start is the next day), or the hours given
 * alone, in hundredths of an hour. Null for a day off, and for a day that is
 * not ready: times without a break said, the same time twice, or hours that
 * are none.
 */
export function draftHours(draft: DayDraft): number | null {
  if (draft.start && draft.end) {
    if (draft.rest === null) return null
    const span = minutesOf(draft.end) - minutesOf(draft.start)
    // The same time twice is no shift: it is not taken as a whole day and night.
    if (span === 0) return null
    const minutes = (span > 0 ? span : span + 24 * 60) - draft.rest
    return minutes > 0 ? roundOre(minutes / 60) : null
  }
  if (draft.hoursOnly.trim() === '') return null
  const hours = parseDecimalInput(draft.hoursOnly)
  return hours !== null && hours > 0 && hours <= 24 ? roundOre(hours) : null
}

/** Times are given but the break is not said yet: the day cannot be counted. */
export const needsRest = (draft: DayDraft): boolean => !!draft.start && !!draft.end && draft.rest === null

const stands = (report: WorkedReport) => report.status === 'pending' || report.status === 'approving' || report.status === 'approved'

/** The days that have a report that stands. */
export const workedDaysOf = (reports: WorkedReport[]): string[] => reports.filter(stands).map((report) => report.work_date)

/** The report that stands for the day, if any: a day is reported once. */
export function reportOf(reports: WorkedReport[], day: string): WorkedReport | null {
  return reports.find((report) => stands(report) && report.work_date === day) ?? null
}

/**
 * A day filled in as the same weekday was last reported, up to eight weeks
 * back: the same times, with the break that makes them come to the hours
 * that were reported, or the hours alone. Empty when that weekday has not
 * been reported.
 */
export function draftFromEarlier(reports: WorkedReport[], day: string): DayDraft {
  for (let week = 1; week <= 8; week += 1) {
    const earlier = reportOf(reports, addDays(day, -7 * week))
    if (!earlier) continue
    if (earlier.start_time && earlier.end_time) {
      const span = minutesOf(earlier.end_time) - minutesOf(earlier.start_time)
      const rest = (span > 0 ? span : span + 24 * 60) - Math.round(Number(earlier.hours) * 60)
      // To the nearest five minutes, never less than none.
      return { start: earlier.start_time.slice(0, 5), end: earlier.end_time.slice(0, 5), rest: Math.max(0, Math.round(rest / 5) * 5), hoursOnly: '' }
    }
    return { ...emptyDay(), hoursOnly: String(Number(earlier.hours)).replace('.', ',') }
  }
  return emptyDay()
}

type Answer = { ok: true } | { ok: false; body: unknown; status: number }

const url = (employmentId: string) => `/api/account/employments/${employmentId}/worked-hours`

export async function reportWorked(
  employmentId: string,
  day: { work_date: string; hours: number; start_time: string | null; end_time: string | null },
): Promise<Answer> {
  const res = await fetch(url(employmentId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...day, note: null }),
  })
  if (res.ok) return { ok: true }
  return { ok: false, body: await res.json().catch(() => null), status: res.status }
}

export async function withdrawWorked(employmentId: string, reportId: string): Promise<Answer> {
  const res = await fetch(`${url(employmentId)}/${reportId}`, { method: 'DELETE' })
  if (res.ok) return { ok: true }
  return { ok: false, body: await res.json().catch(() => null), status: res.status }
}
