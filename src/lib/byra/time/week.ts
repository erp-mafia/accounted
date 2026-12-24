/**
 * One person's week in the time register as a grid: a row per client and
 * activity, a cell per day. Pure, so the page can lay its own unsaved changes
 * over what it read.
 */
import { addDaysIso } from '@/lib/dates/iso'
import { billableShare, sumHours } from './hours'
import type { TimeKind } from './schemas'
import type { TimeEntryRow } from './write'

/** What a row of the week is about: the parts of an entry its cells share. */
export interface TimeLine {
  kind: TimeKind
  company_id: string | null
  client_name: string | null
  activity: string | null
}

export interface TimeGridRow {
  key: string
  line: TimeLine
  /** Seven cells, Monday first: the entries of that day (a day may hold several). */
  cells: TimeEntryRow[][]
  hours: number
}

export interface TimeWeekSums {
  /** Client and internal hours. */
  worked: number
  billable: number
  absence: number
  /** Hours to bill of hours worked, in percent; null without worked hours. */
  share: number | null
  /** All hours per day, Monday first. */
  days: number[]
  total: number
}

const KIND_ORDER: Record<TimeKind, number> = { client: 0, internal: 1, absence: 2 }

/** The days of a week from its Monday. */
export function weekDays(weekStart: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDaysIso(weekStart, i))
}

export function lineKey(line: TimeLine): string {
  const client = line.company_id ?? (line.client_name ?? '').toLocaleLowerCase('sv')
  return [line.kind, client, (line.activity ?? '').toLocaleLowerCase('sv')].join('|')
}

/**
 * The week's rows: one per line the entries have, then the `carried` lines
 * without hours yet (what the person worked on lately, and rows they added on
 * the page), clients first by name, then internal, then absence.
 */
export function buildTimeGrid(entries: readonly TimeEntryRow[], weekStart: string, carried: readonly TimeLine[] = []): TimeGridRow[] {
  const days = weekDays(weekStart)
  const rows = new Map<string, TimeGridRow>()
  const rowOf = (line: TimeLine) => {
    const key = lineKey(line)
    const found = rows.get(key)
    if (found) return found
    const row: TimeGridRow = {
      key,
      line: { kind: line.kind, company_id: line.company_id, client_name: line.client_name, activity: line.activity },
      cells: days.map(() => []),
      hours: 0,
    }
    rows.set(key, row)
    return row
  }
  for (const entry of entries) {
    const day = days.indexOf(entry.worked_on)
    if (day >= 0) rowOf(entry).cells[day]!.push(entry)
  }
  for (const line of carried) rowOf(line)
  for (const row of rows.values()) row.hours = sumHours(row.cells.flat().map((entry) => entry.hours))
  return [...rows.values()].sort(
    (a, b) =>
      KIND_ORDER[a.line.kind] - KIND_ORDER[b.line.kind] ||
      (a.line.client_name ?? '').localeCompare(b.line.client_name ?? '', 'sv') ||
      (a.line.activity ?? '').localeCompare(b.line.activity ?? '', 'sv'),
  )
}

export function timeWeekSums(entries: readonly TimeEntryRow[], weekStart: string): TimeWeekSums {
  const days = weekDays(weekStart)
  const inWeek = entries.filter((entry) => days.includes(entry.worked_on))
  const worked = sumHours(inWeek.filter((entry) => entry.kind !== 'absence').map((entry) => entry.hours))
  const absence = sumHours(inWeek.filter((entry) => entry.kind === 'absence').map((entry) => entry.hours))
  const billable = sumHours(inWeek.map((entry) => entry.billable_hours))
  return {
    worked,
    billable,
    absence,
    share: billableShare(billable, worked),
    days: days.map((day) => sumHours(inWeek.filter((entry) => entry.worked_on === day).map((entry) => entry.hours))),
    total: sumHours([worked, absence]),
  }
}
