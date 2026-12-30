import { parseDecimalInput, roundOre } from '@/lib/money'
import { computePremiums, type PremiumRule } from '@/lib/salary/shift-premium-engine'
import { shiftRowsOfDay } from '@/lib/salary/shift-rows'
import { clockMinutes, MINUTES_PER_DAY, minutesForward, minutesPassed, shiftMinutes, shiftsOfDay, shiftSpans, type WorkedShift } from '@/lib/salary/worked-shifts'
import { addDays } from './days'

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
  /** The shifts of the day, a break between two; one when the report does not say when the break was, none when it has no times. */
  shifts: WorkedShift[]
  note: string | null
  created_at: string
}

/** A break of a day: how long it was, and when it began, which is asked only where it matters. */
export interface DayBreak {
  minutes: number
  /** HH:MM; empty while the person types it again, and null when it has not been said. */
  from: string | null
}

/**
 * A day as the person fills it in: when they began and ended and the breaks
 * they had, from which the hours are counted; or the hours alone, for someone
 * who does not go by the clock. Empty is a day off.
 */
export interface DayDraft {
  start: string
  end: string
  /** An empty list is no break; null until the person has said it once. */
  breaks: DayBreak[] | null
  hoursOnly: string
}

export const emptyDay = (): DayDraft => ({ start: '', end: '', breaks: null, hoursOnly: '' })

/** The breaks with one of them made so long: no minutes takes it away. */
export function withBreak(breaks: readonly DayBreak[] | null, index: number, minutes: number): DayBreak[] {
  const next = [...(breaks ?? [])]
  if (minutes === 0) next.splice(index, 1)
  else next[index] = { minutes, from: next[index]?.from ?? null }
  return next
}

/** Minutes from one time (HH:MM) to the other: one that is earlier on the clock is the next day's. */
const minutesUntil = (from: string, to: string): number => minutesForward(clockMinutes(from), clockMinutes(to))

/** A time on the clock (HH:MM) so many minutes after another. */
const clockAfter = (from: string, minutes: number): string => {
  const at = (clockMinutes(from) + minutes) % MINUTES_PER_DAY
  return `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`
}

/** When a break is over, in minutes from 00:00 on the day: the clock shows an hour more when it skips one on the way. */
function breakOver(day: string, from: number, minutes: number): number {
  let to = from + minutes
  for (;;) {
    const left = minutes - minutesPassed(day, [{ start: from, end: to }])
    if (left <= 0) return to
    to += left
  }
}

/** The day's shifts from one time to the other, parted by the breaks that have a time; null when one is not between them, or is in another. */
function shiftsAround(day: string, start: string, end: string, breaks: readonly DayBreak[]): WorkedShift[] | null {
  const shifts: WorkedShift[] = []
  let at = 0
  const timed = breaks.flatMap(({ from, minutes }) => (from ? { from: minutesUntil(start, from), minutes } : []))
  for (const { from, minutes } of timed.sort((a, b) => a.from - b.from)) {
    if (from === 0 || from < at) return null
    // Two that follow each other are one longer.
    if (from > at) shifts.push({ start_time: clockAfter(start, at), end_time: clockAfter(start, from) })
    at = breakOver(day, clockMinutes(start) + from, minutes) - clockMinutes(start)
  }
  return at < minutesUntil(start, end) ? [...shifts, { start_time: clockAfter(start, at), end_time: end }] : null
}

/** What a day as it is filled in comes to. */
export interface DayRead {
  /**
   * What the person has yet to say before the day can be sent:
   *   - day: it is not whole. One time alone, the same time twice, a break as
   *     long as the day, or hours that are none;
   *   - rest: whether there was a break;
   *   - rest_from: when the break was. Asked when a salary run would have to
   *     guess: the pay depends on it;
   *   - rest_outside: when it really was. It is not inside the day, or two
   *     are in each other.
   * Null when there is nothing left to say.
   */
  left: 'day' | 'rest' | 'rest_from' | 'rest_outside' | null
  /** Its hours, in hundredths; null while something is left to say, and for a day off. */
  hours: number | null
  /** Its shifts, parted by the breaks that have a time; none for a day off, and for hours alone. */
  shifts: WorkedShift[]
}

/**
 * Read a day as it is filled in: the time between start and end less the
 * breaks (an end before the start is the next day), or the hours given alone.
 * `rules`: the OB and overtime rules that pay the person.
 */
export function readDay(day: string, draft: DayDraft, rules: readonly PremiumRule[]): DayRead {
  const unsaid = (left: DayRead['left']): DayRead => ({ left, hours: null, shifts: [] })
  if (!draft.start && !draft.end) {
    const hours = draft.hoursOnly.trim() === '' ? 0 : parseDecimalInput(draft.hoursOnly)
    if (hours === null || hours < 0 || hours > 24) return unsaid('day')
    return { left: null, hours: hours > 0 ? roundOre(hours) : null, shifts: [] }
  }
  // The same time twice is not taken as a whole day and night.
  if (!draft.start || !draft.end || draft.start === draft.end) return unsaid('day')
  if (draft.breaks === null) return unsaid('rest')
  const shifts = shiftsAround(day, draft.start, draft.end, draft.breaks)
  if (!shifts) return unsaid('rest_outside')
  // Each break by its length, not by the gap it leaves between two shifts: the
  // night 02:00 comes twice, times on the clock cannot say every break.
  const start = clockMinutes(draft.start)
  const passed = minutesPassed(day, [{ start, end: start + minutesUntil(draft.start, draft.end) }])
  const hours = roundOre((passed - draft.breaks.reduce((sum, rest) => sum + rest.minutes, 0)) / 60)
  if (hours <= 0 || hours > 24) return unsaid('day')
  const { daysToCheck } = computePremiums({ employeeId: '', baseHourlyRate: 0, workedDays: [{ work_date: day, hours, shifts }], rules })
  return daysToCheck.some(({ reason }) => reason === 'break_not_placed') ? unsaid('rest_from') : { left: null, hours, shifts }
}

/** The breaks that have a time, each from one shift to the next. */
export const breaksBetween = (shifts: readonly WorkedShift[]): { start: string; end: string }[] =>
  shifts.slice(1).map((shift, i) => ({ start: shifts[i].end_time.slice(0, 5), end: shift.start_time.slice(0, 5) }))

const stands = (report: WorkedReport) => report.status === 'pending' || report.status === 'approving' || report.status === 'approved'

/** The days that have a report that stands. */
export const workedDaysOf = (reports: WorkedReport[]): string[] => reports.filter(stands).map((report) => report.work_date)

/** The report that stands for the day, if any: a day is reported once. */
export function reportOf(reports: WorkedReport[], day: string): WorkedReport | null {
  return reports.find((report) => stands(report) && report.work_date === day) ?? null
}

/**
 * A day filled in as the same weekday was last reported, up to eight weeks
 * back: the same times and breaks, with one break more, without a time, when
 * the hours that were reported leave something out beside them; or the hours
 * alone. Empty when that weekday has not been reported.
 */
export function draftFromEarlier(reports: WorkedReport[], day: string): DayDraft {
  for (let week = 1; week <= 8; week += 1) {
    const earlier = reportOf(reports, addDays(day, -7 * week))
    if (!earlier) continue
    const shifts = shiftsOfDay(earlier)
    if (shifts.length === 0) return { ...emptyDay(), hoursOnly: String(Number(earlier.hours)).replace('.', ',') }
    const rows = shiftRowsOfDay({ shifts })
    const spans = shiftSpans(shifts)
    const breaks: DayBreak[] = spans.slice(1).map((span, i) => ({
      minutes: minutesPassed(earlier.work_date, [{ start: spans[i].end, end: span.start }]),
      from: rows[i].end,
    }))
    // To the nearest five minutes: the hours come in hundredths.
    const untimed = Math.round((shiftMinutes(earlier.work_date, shifts) - Number(earlier.hours) * 60) / 5) * 5
    return {
      start: rows[0].start,
      end: rows[rows.length - 1].end,
      breaks: untimed > 0 ? [...breaks, { minutes: untimed, from: null }] : breaks,
      hoursOnly: '',
    }
  }
  return emptyDay()
}

type Answer = { ok: true } | { ok: false; body: unknown; status: number }

const url = (employmentId: string) => `/api/account/employments/${employmentId}/worked-hours`

/** One day to report: its hours and its shifts, none when the hours are all there is. */
export interface NewWorkedReport {
  work_date: string
  hours: number
  shifts: WorkedShift[]
}

export async function reportWorked(employmentId: string, day: NewWorkedReport): Promise<Answer> {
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
