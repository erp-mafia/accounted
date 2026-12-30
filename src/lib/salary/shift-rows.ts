/**
 * The times of a day as the payroll calendar holds them while they are typed:
 * one row per shift, a start and an end, each 'HH:MM' or empty.
 */
import { roundOre } from '@/lib/money'
import {
  hoursOnDates,
  minutesOnDates,
  sameShifts,
  shiftListProblem,
  shiftsOfDay,
  shiftSpans,
  type DayTimes,
  type ShiftSpan,
  type WorkedShift,
} from './worked-shifts'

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

/** The days the dialog is open for. */
export interface OpenDays {
  dates: readonly string[]
  /** One day, as it is registered; none when it is not, or for many at once. */
  stored?: (DayTimes & { hours: number }) | null
  /** One scheduled day: the hours when nobody has said any. */
  scheduled: number
}

/**
 * What a person has changed in the dialog. What is not changed shows the day
 * as it is registered, also when the calendar reads it after the dialog opened.
 */
export interface DayEdit {
  /** The rows as typed; null while they are the day's own. */
  rows: ShiftRow[] | null
  /** The last shifts the typed rows said: a time that is being retyped says none. */
  shifts: WorkedShift[]
  /**
   * The hours typed by hand, over the shifts that had been typed then: none
   * when no time was changed yet. Null while nobody typed any hours.
   */
  typed: { hours: string; over: WorkedShift[] } | null
  /** The rows were the day's own times before they were changed: rows without any then take them away. */
  hadTimes: boolean
}

export const UNCHANGED_DAY: DayEdit = { rows: null, shifts: [], typed: null, hadTimes: false }

const ownShifts = (day: OpenDays): WorkedShift[] => shiftsOfRows(shiftRowsOfDay(day.stored ?? {})).shifts ?? []

const same = (a: WorkedShift[], b: WorkedShift[]): boolean => sameShifts({ shifts: a }, { shifts: b })

export function editRows(edit: DayEdit, rows: ShiftRow[], day: OpenDays): DayEdit {
  const own = ownShifts(day)
  return {
    ...edit,
    rows,
    shifts: shiftsOfRows(rows).shifts ?? (edit.rows ? edit.shifts : own),
    hadTimes: edit.rows ? edit.hadTimes : own.length > 0,
  }
}

export function editHours(edit: DayEdit, hours: string, day: OpenDays): DayEdit {
  return { ...edit, typed: { hours, over: edit.rows && !same(edit.shifts, ownShifts(day)) ? edit.shifts : [] } }
}

/** The hours of break that the hours leave out of the shifts, and nobody has said the time of. */
export function untimedBreak(day: OpenDays, shifts: readonly WorkedShift[], hours: number): number {
  return shifts.length > 0 && hours > 0 ? Math.max(0, roundOre(hoursOnDates(day.dates, shifts) - hours)) : 0
}

/** The longest anybody works without a break (Arbetstidslagen 15 §), in minutes. */
const LONGEST_WITHOUT_BREAK = 5 * 60

/**
 * How much of the untimed break (in hours) the times say now and did not say
 * before.
 *
 * While the day still stands, the break is in there: only a gap between work
 * that stands says when it was, and what lies before an extra shift in the
 * evening does not. It stands while it starts or ends when it did, or has all
 * of its work left, or more than can be done without a break. Else it is
 * another time of the day, and every gap that is new is the break.
 *
 * A gap longer than the break is time off, unless it can be a long lunch: the
 * day was one shift, and none that is left is too long to work without a break.
 * The dialog says what it leaves out, so a day that can be read both ways
 * leaves the break out.
 */
function breakSaid(dates: readonly string[], before: readonly WorkedShift[], now: readonly WorkedShift[], untimed: number): number {
  const [was, is] = [shiftSpans(before), shiftSpans(now)]
  const minutes = (spans: readonly ShiftSpan[]) => minutesOnDates(dates, spans)
  const within = (spans: ShiftSpan[], { start, end }: ShiftSpan) =>
    spans.map((span) => ({ start: Math.max(span.start, start), end: Math.min(span.end, end) })).filter((span) => span.end > span.start)
  const kept = is.flatMap((span) => within(was, span))
  const stands =
    kept.length > 0 &&
    (is[0].start === was[0].start ||
      is[is.length - 1].end === was[was.length - 1].end ||
      minutes(kept) === minutes(was) ||
      minutes(kept) > LONGEST_WITHOUT_BREAK)
  const day = stands ? { start: kept[0].start, end: kept[kept.length - 1].end } : { start: -Infinity, end: Infinity }
  const gaps = (spans: ShiftSpan[]) =>
    within(spans.slice(1).map((next, i) => ({ start: spans[i].end, end: next.start })), day).reduce((sum, gap) => sum + minutes([gap]), 0)
  const said = roundOre(Math.max(0, gaps(is) - gaps(was)) / 60)
  const isLongLunch = was.length === 1 && is.every((span) => minutes([span]) <= LONGEST_WITHOUT_BREAK)
  return said <= untimed || isLongLunch ? said : 0
}

/**
 * The hours the dialog shows. They are worked out from what stands in it, so
 * the order it was typed in does not matter, nor what a time field shows on
 * the way. Nobody said any: the times are counted, and are one scheduled day
 * when there are none. Else they are the hours typed by hand, or those the day
 * is registered with, and when the times are others than they were said for:
 *
 *   - said over times, they leave a break out. It stays left out: 08:00 to
 *     17:00 in eight hours, ended at 16:00, is seven. Until the times say when
 *     it was (breakSaid);
 *   - said without times, or typed before any was changed, they stand as long
 *     as the times hold them.
 */
export function hoursOfEdit(edit: DayEdit, day: OpenDays): string {
  const own = ownShifts(day)
  const shifts = edit.rows ? edit.shifts : own
  const said = edit.typed ?? (day.stored ? { hours: String(Number(day.stored.hours)), over: own } : null)
  if (shifts.length === 0) return said?.hours ?? String(day.scheduled)
  if (said && same(shifts, said.over.length > 0 ? said.over : own)) return said.hours
  const all = hoursOnDates(day.dates, shifts)
  const untimed = said ? untimedBreak(day, said.over, Number(said.hours)) : 0
  const left = !said ? 0 : said.over.length > 0 ? untimed - breakSaid(day.dates, said.over, shifts, untimed) : all - Number(said.hours)
  return String(left > 0 && left < all ? roundOre(all - left) : all)
}

/**
 * What is sent of the edit, or why nothing can be yet (shiftsOfRows). The
 * shifts are left out when nobody changed the times: a day keeps its own.
 */
export function sentOfEdit(
  edit: DayEdit,
  hours: number,
): { hours: number; shifts?: WorkedShift[]; problem: null } | { problem: 'half' | 'order' } {
  if (!edit.rows) return { hours, problem: null }
  const { shifts, problem } = shiftsOfRows(edit.rows)
  if (problem) return { problem }
  return { hours, ...(shifts.length > 0 || edit.hadTimes ? { shifts } : {}), problem: null }
}
