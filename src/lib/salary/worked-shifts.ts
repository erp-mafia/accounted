/**
 * When a day was worked: its shifts, in the order they were worked. The
 * shift-premium (OB) rules go by the clock, so a day worked in two pieces, or
 * with a break in the middle, is two shifts and not one long one.
 *
 * What lies between two shifts is not working time and gets no premium. That
 * is the law's rast (Arbetstidslagen 15 §), which the agreements leave out of
 * the premium in words (Detaljhandelsavtalet 6.1 and 8.1: OB is paid for
 * ordinary working time, and a rast is not working time). A måltidsuppehåll
 * or a pause (16 and 17 §§) is working time, so it is no gap in the list.
 *
 * A day is stored as one row (salary_worked_days): start_time and end_time
 * are the first start and the last end, and shifts lists them when there is
 * more than one. The database holds the three together
 * (salary_worked_days_shifts_shape), so they are read with shiftsOfDay and
 * written with shiftColumns, never one at a time.
 */
import { addDaysIso, stockholmWallTimeToUtc } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'

export interface WorkedShift {
  /** 'HH:MM' or 'HH:MM:SS'. */
  start_time: string
  /** 'HH:MM' or 'HH:MM:SS'. At or before the start: the shift ends the next day. */
  end_time: string
}

/** A shift in minutes from 00:00 on the day's date; past 1440 is the next day. */
export interface ShiftSpan {
  start: number
  end: number
}

/** Time worked on one date, from one time on its clock to another, in minutes from 00:00. */
export interface DatedSpan extends ShiftSpan {
  date: string
}

export const MINUTES_PER_DAY = 24 * 60

/** 02:00 to 03:00: skipped the night summer time begins, and there twice the night it ends. */
const MOVED_HOUR: ShiftSpan = { start: 2 * 60, end: 3 * 60 }

/** As many as a day of punches in and out needs, and a bound on the list. */
export const MAX_SHIFTS_PER_DAY = 24

/**
 * The longest break in a night's work. A shift that starts after midnight
 * within it is the same night's work, gone on after the break. Longer, and the
 * list is either out of order or holds the next day's work, and guessing
 * between the two would put the premium on the wrong date.
 */
const LONGEST_NIGHT_BREAK = 4 * 60

/** Minutes since midnight of an 'HH:MM', 'HH:MM:SS' or 'HH:MM:SS.ffffff'. Seconds are not counted. */
export function clockMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map((part) => parseInt(part, 10))
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) throw new Error(`Invalid time format: ${time}`)
  return hours * 60 + minutes
}

/** Minutes from one time on the clock forward to the next time it shows the other. */
export function minutesForward(from: number, to: number): number {
  return (((to - from) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
}

/**
 * The shifts on one timeline. Each starts the first time the clock shows its
 * start after the shift before it ended, so 22:00 to 02:00 and 02:30 to 06:00
 * is one night. An end at or before the start is the next day's; the same
 * time twice is a whole day and night, as start_time and end_time always read.
 */
export function shiftSpans(shifts: readonly WorkedShift[]): ShiftSpan[] {
  const spans: ShiftSpan[] = []
  for (const shift of shifts) {
    const clockStart = clockMinutes(shift.start_time)
    const before = spans[spans.length - 1]
    const start = before ? before.end + minutesForward(before.end, clockStart) : clockStart
    spans.push({ start, end: start + (minutesForward(clockStart, clockMinutes(shift.end_time)) || MINUTES_PER_DAY) })
  }
  return spans
}

/**
 * Why a list cannot be one day's shifts, as a sentence for the caller who sent
 * it, or null. `index` is the shift it is about. `hoursAreStated`: the day
 * says its hours beside the list, so they are not counted from it.
 */
export function shiftListProblem(
  shifts: readonly WorkedShift[],
  hoursAreStated = false,
): { index: number; message: string } | null {
  if (shifts.length > MAX_SHIFTS_PER_DAY) {
    return { index: MAX_SHIFTS_PER_DAY, message: `A day is at most ${MAX_SHIFTS_PER_DAY} shifts.` }
  }
  const spans = shiftSpans(shifts)
  let worked = 0
  for (const [index, span] of spans.entries()) {
    const { start_time, end_time } = shifts[index]
    // 00:00 to 24:00 is a whole day and says so. The same time twice is one (08:00 to 08:00) only
    // where the hours are said too, as start_time and end_time read it; else it is a shift without a length.
    const saysWholeDay = clockMinutes(end_time) - clockMinutes(start_time) === MINUTES_PER_DAY
    if (span.end - span.start === MINUTES_PER_DAY && !saysWholeDay && !(hoursAreStated && shifts.length === 1)) {
      return { index, message: `A shift cannot start and end at the same time (${start_time}).` }
    }
    const before = spans[index - 1]
    if (before && span.start >= MINUTES_PER_DAY && span.start - before.end > LONGEST_NIGHT_BREAK) {
      return {
        index,
        message:
          `The shift from ${start_time} to ${end_time} would be on the day after work_date, long after the one before it ended at ${shifts[index - 1].end_time}. ` +
          'List the shifts in the order they were worked and without overlap. Work on the next day goes on its own work_date.',
      }
    }
    // The hours, not the time from first to last: 02:30 to 06:00 and 22:00 to 06:00 is one date of 11.5 hours.
    worked += span.end - span.start
    if (worked > MINUTES_PER_DAY) return { index, message: 'The shifts of a day come to at most 24 hours.' }
  }
  return null
}

/**
 * One day's spans as time worked, each minute on the date it was worked: split
 * at midnight, and as many minutes as passed on the nights the clocks change.
 */
export function spansByDate(workDate: string, spans: readonly ShiftSpan[]): DatedSpan[] {
  let worked = [...spans]
  const lastMinute = Math.max(...spans.map((span) => span.end))
  for (let day = 0; day * MINUTES_PER_DAY < lastMinute; day++) worked = acrossMovedHour(worked, workDate, day)
  return worked.flatMap((span) => {
    const parts: DatedSpan[] = []
    for (let day = Math.floor(span.start / MINUTES_PER_DAY); day * MINUTES_PER_DAY < span.end; day++) {
      const midnight = day * MINUTES_PER_DAY
      parts.push({
        date: addDaysIso(workDate, day),
        start: Math.max(span.start - midnight, 0),
        end: Math.min(span.end - midnight, MINUTES_PER_DAY),
      })
    }
    return parts
  })
}

/** From the start to the end of the work a span is part of: with those that only a break of the night lies between. */
function pieceOfWork(spans: readonly ShiftSpan[], at: number): ShiftSpan {
  const goesOn = (i: number) => i > 0 && i < spans.length && spans[i].start - spans[i - 1].end <= LONGEST_NIGHT_BREAK
  let [first, last] = [at, at]
  while (goesOn(first)) first--
  while (goesOn(last + 1)) last++
  return { start: spans[first].start, end: spans[last].end }
}

/**
 * The spans, in order, with the hour the clock is moved on one of their dates.
 * In March there is no 02:00 to 03:00, so none of it was worked. In October
 * there are two, so the shift that goes on through both is two spans that each
 * hold it.
 *
 * A time between 02:00 and 03:00 that October night does not say which of the
 * two it is. A break is then as long as the clock shows: 22:00 to 02:00 and
 * 02:30 to 06:00 is half an hour off in a night of nine. Work that starts or
 * ends in the hour is the shorter of what it can be: 00:00 to 02:00 is two
 * hours, whatever is worked later that day.
 */
function acrossMovedHour(spans: ShiftSpan[], workDate: string, day: number): ShiftSpan[] {
  const hour = { start: day * MINUTES_PER_DAY + MOVED_HOUR.start, end: day * MINUTES_PER_DAY + MOVED_HOUR.end }
  const at = spans.findIndex((span) => span.start < hour.end && span.end >= hour.start)
  if (at === -1) return spans
  const midnight = (offset: number) => stockholmWallTimeToUtc(addDaysIso(workDate, offset), '00:00').getTime()
  const extra = (midnight(day + 1) - midnight(day)) / 60_000 - MINUTES_PER_DAY
  if (extra === 0) return spans
  const withLength = (list: ShiftSpan[]) => list.filter((span) => span.end > span.start)
  if (extra < 0) {
    return withLength(
      spans.flatMap(({ start, end }) => [
        { start, end: Math.min(end, hour.start) },
        { start: Math.max(start, hour.end), end },
      ]),
    )
  }
  const work = pieceOfWork(spans, at)
  if (work.start >= hour.start || work.end < hour.end) return spans
  return withLength([
    ...spans.slice(0, at),
    { start: spans[at].start, end: hour.end },
    { start: hour.start, end: spans[at].end },
    ...spans.slice(at + 1),
  ])
}

/** The minutes the spans hold, with as many as passed on the nights the clocks change. */
export function minutesPassed(workDate: string, spans: readonly ShiftSpan[]): number {
  return spansByDate(workDate, spans).reduce((sum, part) => sum + part.end - part.start, 0)
}

/** The minutes worked in the shifts. */
export function shiftMinutes(workDate: string, shifts: readonly WorkedShift[]): number {
  return minutesPassed(workDate, shiftSpans(shifts))
}

/** The hours the shifts come to, in hundredths. */
export function shiftHours(workDate: string, shifts: readonly WorkedShift[]): number {
  return roundOre(shiftMinutes(workDate, shifts) / 60)
}

/** The hours of a day as it was sent: those it says, else what its shifts come to on its date; undefined with neither. */
export function sentHours(workDate: string, day: { hours?: number; shifts?: readonly WorkedShift[] | null }): number | undefined {
  return day.hours ?? (day.shifts?.length ? shiftHours(workDate, day.shifts) : undefined)
}

/** The minutes the spans hold on several dates at once: those of an ordinary date. On one date, its own. */
export function minutesOnDates(dates: readonly string[], spans: readonly ShiftSpan[]): number {
  if (dates.length === 1) return minutesPassed(dates[0], spans)
  return spans.reduce((sum, span) => sum + span.end - span.start, 0)
}

/** The hours the shifts come to on the dates, in hundredths. */
export function hoursOnDates(dates: readonly string[], shifts: readonly WorkedShift[]): number {
  return roundOre(minutesOnDates(dates, shiftSpans(shifts)) / 60)
}

/**
 * The hours of one of several dates that were sent alike. Hours that were said
 * are an ordinary date's: the night the clocks change has an hour more or less,
 * as its shifts do.
 */
export function sentHoursOn(
  date: string,
  sent: { dates: readonly string[]; hours?: number; shifts?: readonly WorkedShift[] | null },
): number | undefined {
  if (sent.hours === undefined || !sent.shifts?.length) return sentHours(date, sent)
  const hours = roundOre(sent.hours + shiftHours(date, sent.shifts) - hoursOnDates(sent.dates, sent.shifts))
  return hours > 0 && hours <= 24 ? hours : sent.hours
}

/** The day's times as a row or a request carries them. */
export interface DayTimes {
  start_time?: string | null
  end_time?: string | null
  shifts?: readonly WorkedShift[] | null
}

/** The shifts of a day, in the order they were worked; none when its times are not known. */
export function shiftsOfDay(day: DayTimes): WorkedShift[] {
  if (day.shifts && day.shifts.length > 0) return day.shifts.map(({ start_time, end_time }) => ({ start_time, end_time }))
  return day.start_time && day.end_time ? [{ start_time: day.start_time, end_time: day.end_time }] : []
}

/** The day's shifts to the minute, whether their times carry seconds or not. */
export function shiftsToTheMinute(day: DayTimes): WorkedShift[] {
  return shiftsOfDay(day).map((shift) => ({ start_time: shift.start_time.slice(0, 5), end_time: shift.end_time.slice(0, 5) }))
}

/** The day's shifts as a person reads them: '08:00-12:00, 13:00-17:00'; empty when its times are not known. */
export function shiftsText(day: DayTimes): string {
  return shiftsToTheMinute(day)
    .map((shift) => `${shift.start_time}-${shift.end_time}`)
    .join(', ')
}

/** Whether two days were worked in the same shifts, to the second, whether their times carry seconds or not. */
export function sameShifts(a: DayTimes, b: DayTimes): boolean {
  const key = (day: DayTimes) =>
    shiftsOfDay(day)
      .map((shift) => `${withSeconds(shift.start_time)}-${withSeconds(shift.end_time)}`)
      .join()
  return key(a) === key(b)
}

/** 'HH:MM' as 'HH:MM:00', the way Postgres writes a time. */
function withSeconds(time: string): string {
  return time.length === 5 ? `${time}:00` : time
}

/** Whether two times are the same, whether they are written with seconds or not. */
export const sameClockTime = (a: string, b: string): boolean => withSeconds(a) === withSeconds(b)

/**
 * The columns a day's times are stored in, always written together. One shift
 * is start_time and end_time alone, so each day is stored one way only.
 */
export function shiftColumns(day: DayTimes): {
  start_time: string | null
  end_time: string | null
  shifts: WorkedShift[] | null
} {
  if (!day.shifts || day.shifts.length === 0) {
    return { start_time: day.start_time ?? null, end_time: day.end_time ?? null, shifts: null }
  }
  const shifts = day.shifts.map((shift) => ({
    start_time: withSeconds(shift.start_time),
    end_time: withSeconds(shift.end_time),
  }))
  return {
    start_time: shifts[0].start_time,
    end_time: shifts[shifts.length - 1].end_time,
    shifts: shifts.length > 1 ? shifts : null,
  }
}
