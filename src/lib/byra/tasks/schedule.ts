/**
 * The schedule of a byrå recurring task (public.byra_task_rules), and the one
 * home of the rule that says on which days a task falls due: weekly on an
 * ISO weekday (1 = Monday), or on a day of the month every month, every
 * quarter (a month and every third month after it) or every year (one month).
 * A month shorter than that day uses its last day (the 31st falls on 30
 * November and on the 28th or 29th in February). A rule is in force from
 * starts_on up to the day before ended_on. The tasks of a week are computed
 * from this when the week is shown; nothing copies them into rows (issue
 * #4152).
 */
import { addDaysIso } from '@/lib/dates/iso'
import { addMonths, dayInMonth, isoWeekday, monthOf } from '@/lib/forecast/calendar'

export const TASK_CADENCES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const
export type TaskCadence = (typeof TASK_CADENCES)[number]

export interface TaskSchedule {
  cadence: TaskCadence
  /** Weekly: 1 = Monday ... 7 = Sunday. Null on the other cadences. */
  weekday: number | null
  /** Monthly, quarterly and yearly: 1 to 31. Null on a weekly rule. */
  month_day: number | null
  /**
   * Yearly: 1 = January ... 12 = December. Quarterly: 1 to 3, the first of its
   * four months in a year (2 = February, May, August and November). Null on a
   * weekly or monthly rule.
   */
  month: number | null
}

export type ScheduleField = Exclude<keyof TaskSchedule, 'cadence'>

/** The fields each cadence names its days with; the others are null on it. */
export const SCHEDULE_FIELDS: Record<TaskCadence, readonly ScheduleField[]> = {
  weekly: ['weekday'],
  monthly: ['month_day'],
  quarterly: ['month', 'month_day'],
  yearly: ['month', 'month_day'],
}

/** A schedule and the days it is in force (both YYYY-MM-DD; ended_on is the first day without it). */
export interface TaskRuleDays extends TaskSchedule {
  starts_on: string
  ended_on: string | null
}

/** The four months of a year a quarterly rule falls due in, earliest first, from any one of them. */
export function quarterlyMonths(month: number): number[] {
  const first = ((month - 1) % 3) + 1
  return [first, first + 3, first + 6, first + 9]
}

/**
 * The schedule of a cadence: its own fields, and null for the ones it does not
 * use. A quarterly schedule may name any of its four months; it is kept as
 * the first of them, so one schedule has one spelling.
 */
export function scheduleFor(cadence: TaskCadence, fields: Partial<Record<ScheduleField, number | null>>): TaskSchedule {
  const value = (field: ScheduleField) => (SCHEDULE_FIELDS[cadence].includes(field) ? fields[field] ?? null : null)
  const month = value('month')
  return {
    cadence,
    weekday: value('weekday'),
    month_day: value('month_day'),
    month: cadence === 'quarterly' && month !== null ? quarterlyMonths(month)[0]! : month,
  }
}

/** Whether a rule on a day of the month falls due in this month (YYYY-MM). */
function fallsInMonth(rule: TaskSchedule, month: string): boolean {
  if (rule.cadence === 'monthly') return true
  if (!rule.month) return false
  const number = Number(month.slice(5, 7))
  return rule.cadence === 'quarterly' ? quarterlyMonths(rule.month).includes(number) : number === rule.month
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
    if (!fallsInMonth(rule, month)) continue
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
  return a.cadence === b.cadence && SCHEDULE_FIELDS[a.cadence].every((field) => (a[field] ?? null) === (b[field] ?? null))
}
