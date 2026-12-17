/**
 * The week of the byrå's tasks as the agent doors answer it
 * (GET /api/v1/byra/tasks, gnubok_list_byra_tasks): snake_case, names beside
 * the ids, and the owner filter the dashboard's person picker applies.
 */
import type { ByraTasksPageData } from './load'
import { filterWeekByOwner, matchesOwner, weekCounts, type OwnerFilter, type TaskOccurrence } from './week'

/** The owner filter from the doors' `owner` argument: a user id, `none` (no owner) or absent (everyone). */
export function ownerFilterOf(owner: string | null | undefined): OwnerFilter {
  if (!owner) return { kind: 'all' }
  return owner === 'none' ? { kind: 'none' } : { kind: 'person', userId: owner.toLowerCase() }
}

export function byraTaskWeekWire(data: ByraTasksPageData, filter: OwnerFilter) {
  const nameOf = (userId: string | null) => (userId ? data.names[userId] ?? null : null)
  const week = filterWeekByOwner(data.week, filter)
  const task = (t: TaskOccurrence) => ({
    rule_id: t.ruleId,
    company_id: t.companyId,
    company_name: t.companyName,
    title: t.title,
    note: t.note,
    due_date: t.dueDate,
    owner_user_id: t.ownerId,
    owner_name: nameOf(t.ownerId),
    done: t.done ? { done_by_user_id: t.done.byId, done_by_name: nameOf(t.done.byId), done_at: t.done.at } : null,
    late: t.late,
  })
  return {
    team: data.team,
    week: { start: week.weekStart, end: week.weekEnd, label: week.weekLabel, is_current: week.isCurrentWeek },
    summary: weekCounts(week),
    late: week.late.map(task),
    days: week.days.map((day) => ({ date: day.date, tasks: day.tasks.map(task) })),
    rules: data.rules
      .filter((rule) => matchesOwner(rule.ownerId, filter))
      .map((rule) => ({
        rule_id: rule.id,
        company_id: rule.company_id,
        company_name: rule.companyName,
        title: rule.title,
        note: rule.note,
        cadence: rule.cadence,
        weekday: rule.weekday,
        month_day: rule.month_day,
        month: rule.month,
        owner_user_id: rule.ownerId,
        owner_name: nameOf(rule.ownerId),
        starts_on: rule.starts_on,
      })),
    people: data.members.map((member) => ({
      user_id: member.userId,
      name: member.name,
      is_you: member.userId === data.userId,
      /** The clients this person can own and tick tasks for. */
      company_ids: member.companyIds,
    })),
  }
}

export type ByraTaskWeekWire = ReturnType<typeof byraTaskWeekWire>
