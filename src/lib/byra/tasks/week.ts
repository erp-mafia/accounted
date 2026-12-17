/**
 * A week of a byrå's recurring tasks, assembled from the rules and the ticks
 * (pure: the reads live in ./load.ts). Every task of the shown week comes
 * from the rules (./schedule.ts); a tick only marks one done. The current
 * week also lists the tasks left undone in the weeks before it, as late.
 */
import { addDaysIso, isPastDue } from '@/lib/dates/iso'
import { isoWeekLabel, startOfIsoWeek } from '@/lib/forecast/calendar'
import { dueDatesBetween, type TaskCadence, type TaskRuleDays } from './schedule'

/**
 * How many weeks back a task left undone still shows as late: one quarter, and
 * a year for a yearly task. So a quarterly or yearly task left undone never
 * leaves the list before the week it falls due again in.
 */
const LATE_LOOKBACK_WEEKS = 13
const LATE_LOOKBACK_WEEKS_YEARLY = 52

/** The first day whose undone tasks of this cadence still show as late on the week starting `weekStart`. */
const lateWindowStart = (weekStart: string, cadence?: TaskCadence) =>
  addDaysIso(weekStart, -7 * (cadence === 'yearly' ? LATE_LOOKBACK_WEEKS_YEARLY : LATE_LOOKBACK_WEEKS))

export interface TaskRuleRow extends TaskRuleDays {
  id: string
  company_id: string
  title: string
  note: string | null
  assignee_user_id: string | null
}

export interface TaskTickRow {
  rule_id: string
  occurrence_date: string
  done_by: string | null
  done_at: string
}

export interface TaskOccurrence {
  /** `<rule id>:<due date>`, unique within a week view. */
  key: string
  ruleId: string
  companyId: string
  companyName: string
  title: string
  note: string | null
  dueDate: string
  /** The owner; null when the rule has none, or its owner no longer reaches the client or left the team. */
  ownerId: string | null
  /** Who ticked it and when, or null while it is open. */
  done: { byId: string | null; at: string } | null
  /** Open, and its due date has passed. */
  late: boolean
}

export interface TaskWeek {
  /** The Monday of the shown week. */
  weekStart: string
  /** Its Sunday. */
  weekEnd: string
  /** ISO 8601, e.g. 2026-W48. */
  weekLabel: string
  isCurrentWeek: boolean
  /** On the current week: the tasks of the rules in force left undone in the weeks before it, earliest first. Empty on any other week. */
  late: TaskOccurrence[]
  /** The seven days of the shown week, Monday first. */
  days: Array<{ date: string; tasks: TaskOccurrence[] }>
}

/** A task is late while it is open and its due date has passed. */
function isLate(done: TaskOccurrence['done'], dueDate: string, today: string): boolean {
  return done === null && isPastDue(dueDate, today)
}

/** The owner a task shows: its assignee while they are in the team and reach the client, else none. */
export function shownOwner(
  rule: Pick<TaskRuleRow, 'company_id' | 'assignee_user_id'>,
  reach: ReadonlyMap<string, ReadonlySet<string>>,
): string | null {
  const owner = rule.assignee_user_id
  return owner && reach.get(rule.company_id)?.has(owner) ? owner : null
}

/**
 * The days whose ticks a week view needs: the shown week, and on the current
 * week the late window before it, which for a yearly task starts on yearlyFrom.
 */
export function tickWindow(weekStart: string, today: string): { from: string; to: string; yearlyFrom: string } {
  const to = addDaysIso(weekStart, 6)
  if (weekStart !== startOfIsoWeek(today)) return { from: weekStart, to, yearlyFrom: weekStart }
  return { from: lateWindowStart(weekStart), to, yearlyFrom: lateWindowStart(weekStart, 'yearly') }
}

interface BuildInput {
  weekStart: string
  today: string
  rules: readonly TaskRuleRow[]
  ticks: readonly TaskTickRow[]
  companyNames: ReadonlyMap<string, string>
  /** Per client company, the team members who reach it now. */
  reach: ReadonlyMap<string, ReadonlySet<string>>
}

export function buildTaskWeek(input: BuildInput): TaskWeek {
  const { weekStart, today } = input
  const weekEnd = addDaysIso(weekStart, 6)
  const isCurrentWeek = weekStart === startOfIsoWeek(today)
  const ticks = new Map(input.ticks.map((tick) => [`${tick.rule_id}:${tick.occurrence_date}`, tick]))

  const occurrence = (rule: TaskRuleRow, dueDate: string): TaskOccurrence => {
    const key = `${rule.id}:${dueDate}`
    const tick = ticks.get(key)
    const done = tick ? { byId: tick.done_by, at: tick.done_at } : null
    return {
      key,
      ruleId: rule.id,
      companyId: rule.company_id,
      companyName: input.companyNames.get(rule.company_id) ?? '',
      title: rule.title,
      note: rule.note,
      dueDate,
      ownerId: shownOwner(rule, input.reach),
      done,
      late: isLate(done, dueDate, today),
    }
  }

  const byDayThenName = (a: TaskOccurrence, b: TaskOccurrence) =>
    a.dueDate.localeCompare(b.dueDate) ||
    a.companyName.localeCompare(b.companyName, 'sv') ||
    a.title.localeCompare(b.title, 'sv')

  const inWeek: TaskOccurrence[] = []
  const late: TaskOccurrence[] = []
  for (const rule of input.rules) {
    // A client the caller no longer reaches has no name here: its rules stay out.
    if (!input.companyNames.has(rule.company_id)) continue
    for (const day of dueDatesBetween(rule, weekStart, weekEnd)) inWeek.push(occurrence(rule, day))
    // Late is what is still to do: a removed or rescheduled rule leaves the late list (its own weeks keep its days).
    if (!isCurrentWeek || rule.ended_on !== null) continue
    for (const day of dueDatesBetween(rule, lateWindowStart(weekStart, rule.cadence), addDaysIso(weekStart, -1))) {
      const task = occurrence(rule, day)
      if (!task.done) late.push(task)
    }
  }

  inWeek.sort(byDayThenName)
  late.sort(byDayThenName)
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = addDaysIso(weekStart, i)
    return { date, tasks: inWeek.filter((task) => task.dueDate === date) }
  })

  return { weekStart, weekEnd, weekLabel: isoWeekLabel(weekStart), isCurrentWeek, late, days }
}

/** The week with ticks made since it was read laid over it (key: TaskOccurrence.key; null is an untick). */
export function withTicks(
  week: TaskWeek,
  ticks: ReadonlyMap<string, TaskOccurrence['done']>,
  today: string,
): TaskWeek {
  if (ticks.size === 0) return week
  const tick = (task: TaskOccurrence): TaskOccurrence => {
    if (!ticks.has(task.key)) return task
    const done = ticks.get(task.key) ?? null
    return { ...task, done, late: isLate(done, task.dueDate, today) }
  }
  return {
    ...week,
    late: week.late.map(tick),
    days: week.days.map((day) => ({ ...day, tasks: day.tasks.map(tick) })),
  }
}

/** The owner filter of the week view: everyone, the tasks without an owner, or one person's. */
export type OwnerFilter = { kind: 'all' } | { kind: 'none' } | { kind: 'person'; userId: string }

/** Whether a task or rule with this shown owner passes the filter. */
export function matchesOwner(ownerId: string | null, filter: OwnerFilter): boolean {
  if (filter.kind === 'all') return true
  return filter.kind === 'none' ? ownerId === null : ownerId === filter.userId
}

export function filterWeekByOwner(week: TaskWeek, filter: OwnerFilter): TaskWeek {
  if (filter.kind === 'all') return week
  const keep = (task: TaskOccurrence) => matchesOwner(task.ownerId, filter)
  return {
    ...week,
    late: week.late.filter(keep),
    days: week.days.map((day) => ({ ...day, tasks: day.tasks.filter(keep) })),
  }
}

/** The counts of the line above the week: its tasks, how many are done, and how many are late (the week's and the ones before it). */
export function weekCounts(week: TaskWeek): { tasks: number; done: number; late: number } {
  const tasks = week.days.flatMap((day) => day.tasks)
  return {
    tasks: tasks.length,
    done: tasks.filter((task) => task.done).length,
    // A late task ticked on this page stays in its list as done until the next read: it is no longer late.
    late: [...week.late, ...tasks].filter((task) => task.late).length,
  }
}
