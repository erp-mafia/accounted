/**
 * The times of a day as the payroll calendar holds them while they are typed:
 * one row per shift, a start and an end, each 'HH:MM' or empty.
 */
import { roundOre } from '@/lib/money'
import { sameShifts, shiftHours, shiftListProblem, shiftsOfDay, type DayTimes, type WorkedShift } from './worked-shifts'

export interface ShiftRow {
  start: string
  end: string
}

export const emptyShiftRow = (): ShiftRow => ({ start: '', end: '' })

/** A stored time in a time field, which has no 24:00: a shift that ends at 00:00 ends at the same midnight. */
const fieldTime = (time: string): string => (time.slice(0, 5) === '24:00' ? '00:00' : time.slice(0, 5))

/** The rows a stored day opens with: its shifts, or one empty row when it has no times. */
export function shiftRowsOfDay(day: DayTimes): ShiftRow[] {
  const rows = shiftsOfDay(day).map((shift) => ({ start: fieldTime(shift.start_time), end: fieldTime(shift.end_time) }))
  return rows.length > 0 ? rows : [emptyShiftRow()]
}

/**
 * The shifts the rows say, or why they say none yet: half, a row with only
 * its start or its end; order, shifts that cannot be one day's work as they
 * stand (shiftListProblem). An empty row is no shift. The dialog shows the
 * hours beside the times, so the same time twice is a whole day and night.
 */
export function shiftsOfRows(
  rows: readonly ShiftRow[],
): { shifts: WorkedShift[]; problem: null } | { shifts: null; problem: 'half' | 'order' } {
  const typed = rows.filter((row) => row.start || row.end)
  if (typed.some((row) => !row.start || !row.end)) return { shifts: null, problem: 'half' }
  const shifts = typed.map((row) => ({
    start_time: row.start,
    // Midnight to midnight is the whole day, which the field has no other way to say.
    end_time: row.start === '00:00' && row.end === '00:00' ? '24:00' : row.end,
  }))
  return shiftListProblem(shifts, true) ? { shifts: null, problem: 'order' } : { shifts, problem: null }
}

/**
 * What a person has changed in the dialog, over the days as they are
 * registered. What is not changed shows the day itself, also when the calendar
 * reads it after the dialog opened, and its times are not sent: a day keeps
 * the times nobody touched.
 */
export interface DayEdit {
  /** The rows as typed; null while they are the day's own. */
  rows: ShiftRow[] | null
  /** The last shifts the typed rows said: a time that is being retyped says none. */
  shifts: WorkedShift[]
  /** The hours as typed, or as the times give them; null while they are the day's own. */
  hours: string | null
  /** The hours are all of the times, on each date: nobody typed them, and no break is left out. */
  counted: boolean
  /** The rows were the day's own times before they were changed: rows without any then take them away. */
  hadTimes: boolean
}

export const UNCHANGED_DAY: DayEdit = { rows: null, shifts: [], hours: null, counted: false, hadTimes: false }

/** What the shifts come to on most of the dates: the night the clocks change is an hour longer or shorter. */
const hoursOnMost = (dates: readonly string[], shifts: readonly WorkedShift[]): number =>
  dates.map((date) => shiftHours(date, shifts)).sort((a, b) => a - b)[Math.floor(dates.length / 2)]

/** The hours of break that the day's hours leave out of its times, and nobody has said the time of. */
export function untimedBreak(dates: readonly string[], shifts: readonly WorkedShift[], hours: number): number {
  return shifts.length > 0 && hours > 0 ? Math.max(0, roundOre(hoursOnMost(dates, shifts) - hours)) : 0
}

/**
 * The rows changed. The hours follow the times: they are counted when the
 * shifts are others than before, and are the day's own again when the times
 * are, or when there are none. Half a time, or an empty row more or less,
 * changes no shift and leaves the hours alone.
 *
 * A break that nobody has said the time of stays left out when a shift gets
 * another start or end: 08:00 to 17:00 with an hour off, ended at 16:00, is
 * seven hours. With a shift more or less it is counted anew, since that is how
 * the break is said.
 *
 * `hours`: those the dialog shows, before the change.
 */
export function editRows(edit: DayEdit, rows: ShiftRow[], day: { dates: readonly string[]; hours: number; stored?: DayTimes }): DayEdit {
  const own = shiftsOfRows(shiftRowsOfDay(day.stored ?? {})).shifts ?? []
  const before = edit.rows ? edit.shifts : own
  const { shifts } = shiftsOfRows(rows)
  const next = { ...edit, rows, shifts: shifts ?? before, hadTimes: edit.rows ? edit.hadTimes : own.length > 0 }
  if (!shifts || sameShifts({ shifts: before }, { shifts })) return next
  if (shifts.length === 0 || sameShifts({ shifts }, { shifts: own })) return { ...next, hours: null, counted: false }
  const all = hoursOnMost(day.dates, shifts)
  const less = roundOre(all - (shifts.length === before.length ? untimedBreak(day.dates, before, day.hours) : 0))
  return less > 0 && less < all ? { ...next, hours: String(less), counted: false } : { ...next, hours: String(all), counted: true }
}

/**
 * What is sent of the edit, or why nothing can be yet (shiftsOfRows). The
 * shifts are left out when nobody changed the times, and the hours when they
 * are the times': each date then counts its own.
 */
export function sentOfEdit(
  edit: DayEdit,
  hours: number,
): { hours?: number; shifts?: WorkedShift[]; problem: null } | { problem: 'half' | 'order' } {
  if (!edit.rows) return { hours, problem: null }
  const { shifts, problem } = shiftsOfRows(edit.rows)
  if (problem) return { problem }
  return {
    ...(edit.counted ? {} : { hours }),
    ...(shifts.length > 0 || edit.hadTimes ? { shifts } : {}),
    problem: null,
  }
}
