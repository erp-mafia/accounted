/**
 * The schedule of a byrå recurring task (public.byra_task_rules), and the one
 * home of the rule that says on which days a task falls due: weekly on an
 * ISO weekday (1 = Monday), or monthly on a day of the month, where a month
 * shorter than that day uses its last day (the 31st falls on 30 November and
 * on the 28th or 29th in February). A rule is in force from starts_on up to
 * the day before ended_on. The tasks of a week are computed from this when
 * the week is shown; nothing copies them into rows (issue #4152).
 */
import { addDaysIso } from '@/lib/dates/iso'
import { addMonths, dayInMonth, isoWeekday, monthOf } from '@/lib/forecast/calendar'

export const TASK_CADENCES = ['weekly', 'monthly'] as const
export type TaskCadence = (typeof TASK_CADENCES)[number]

export interface TaskSchedule {
  cadence: TaskCadence
  /** Weekly: 1 = Monday ... 7 = Sunday. Null on a monthly rule. */
  weekday: number | null
  /** Monthly: 1 to 31. Null on a weekly rule. */
  month_day: number | null
}

/** A schedule and the days it is in force (both YYYY-MM-DD; ended_on is the first day without it). */
export interface TaskRuleDays extends TaskSchedule {
  starts_on: string
  ended_on: string | null
}

/** The schedule of a cadence: its own day, and null for the day field the cadence does not use. */
export function scheduleFor(cadence: TaskCadence, weekday: number | null | undefined, monthDay: number | null | undefined): TaskSchedule {
  return {
    cadence,
    weekday: cadence === 'weekly' ? weekday ?? null : null,
    month_day: cadence === 'monthly' ? monthDay ?? null : null,
  }
}

/** Every day from `from` through `to` (YYYY-MM-DD, inclusive) the rule falls due on, earliest first. */
export function dueDatesBetween(rule: TaskRuleDays, from: string, to: string): string[] {
  const first = from > rule.starts_on ? from : rule.starts_on
  const lastInForce = rule.ended_on ? addDaysIso(rule.ended_on, -1) : null
  const last = lastInForce !== null && lastInForce < to ? lastInForce : to
  if (first > last) return []

  const days: string[] = []
  if (rule.cadence === 'weekly') {
    if (!rule.weekday) return days
    for (let day = addDaysIso(first, (rule.weekday - isoWeekday(first) + 7) % 7); day <= last; day = addDaysIso(day, 7)) {
      days.push(day)
    }
    return days
  }
  if (!rule.month_day) return days
  for (let month = monthOf(first); month <= monthOf(last); month = addMonths(month, 1)) {
    const day = dayInMonth(month, rule.month_day)
    if (day >= first && day <= last) days.push(day)
  }
  return days
}

/** Whether the rule falls due on `date` (YYYY-MM-DD). */
export function fallsDueOn(rule: TaskRuleDays, date: string): boolean {
  return dueDatesBetween(rule, date, date).length === 1
}

/** Whether two schedules fall due on the same days. Another schedule is another rule. */
export function sameSchedule(a: TaskSchedule, b: TaskSchedule): boolean {
  return a.cadence === b.cadence && (a.weekday ?? null) === (b.weekday ?? null) && (a.month_day ?? null) === (b.month_day ?? null)
}
