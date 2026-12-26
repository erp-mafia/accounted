import { describe, expect, it } from 'vitest'
import { shiftListProblem, type DayTimes, type WorkedShift } from '../worked-shifts'
import {
  editRows,
  emptyShiftRow,
  sentOfEdit,
  shiftRowsOfDay,
  shiftsOfRows,
  UNCHANGED_DAY,
  untimedBreak,
  type DayEdit,
  type ShiftRow,
} from '../shift-rows'

/** '10:00-13:00 17:00-20:00' as rows; '-' is an empty one. */
const rows = (text: string): ShiftRow[] =>
  text.split(' ').map((row) => {
    const [start, end] = row.split('-')
    return { start, end }
  })

describe('shiftsOfRows', () => {
  it('reads the rows as the shifts they say, and leaves out empty ones', () => {
    expect(shiftsOfRows(rows('12:00-16:00 17:00-21:00'))).toEqual({
      shifts: [
        { start_time: '12:00', end_time: '16:00' },
        { start_time: '17:00', end_time: '21:00' },
      ],
      problem: null,
    })
    expect(shiftsOfRows(rows('22:00-06:00 -'))).toEqual({ shifts: [{ start_time: '22:00', end_time: '06:00' }], problem: null })
    expect(shiftsOfRows([emptyShiftRow()])).toEqual({ shifts: [], problem: null })
  })

  it('says when a row is half filled in, or when the shifts cannot be one day', () => {
    expect(shiftsOfRows(rows('12:00- 17:00-21:00'))).toEqual({ shifts: null, problem: 'half' })
    expect(shiftsOfRows(rows('-16:00'))).toEqual({ shifts: null, problem: 'half' })
    // The evening before the morning, and two that overlap.
    for (const day of ['17:00-20:00 10:00-13:00', '12:00-16:00 15:00-18:00']) {
      expect(shiftsOfRows(rows(day)), day).toEqual({ shifts: null, problem: 'order' })
    }
  })

  it('reads the same time twice as a whole day and night: the dialog shows its 24 hours', () => {
    expect(shiftsOfRows(rows('08:00-08:00'))).toEqual({ shifts: [{ start_time: '08:00', end_time: '08:00' }], problem: null })
  })

  it('reads midnight to midnight as the whole day, which a time field has no 24:00 for', () => {
    expect(shiftsOfRows(rows('00:00-00:00'))).toEqual({ shifts: [{ start_time: '00:00', end_time: '24:00' }], problem: null })
  })
})

describe('shiftRowsOfDay', () => {
  it('opens a stored day as its shifts, and one without times as an empty row', () => {
    const shifts = [{ start_time: '12:00:00', end_time: '16:00:00' }, { start_time: '17:00:00', end_time: '21:00:00' }]
    expect(shiftRowsOfDay({ start_time: '12:00:00', end_time: '21:00:00', shifts })).toEqual(rows('12:00-16:00 17:00-21:00'))
    expect(shiftRowsOfDay({ start_time: '22:00:00', end_time: '06:00:00', shifts: null })).toEqual(rows('22:00-06:00'))
    expect(shiftRowsOfDay({ start_time: null, end_time: null, shifts: null })).toEqual([emptyShiftRow()])
  })

  it('gives back the shifts it was opened with, when nobody changed them', () => {
    const days: WorkedShift[][] = [
      [{ start_time: '08:00:00', end_time: '16:30:00' }],
      [{ start_time: '00:00:00', end_time: '24:00:00' }],
      [{ start_time: '16:00:00', end_time: '19:00:00' }, { start_time: '20:00:00', end_time: '24:00:00' }],
      [{ start_time: '22:00:00', end_time: '02:00:00' }, { start_time: '02:30:00', end_time: '06:00:00' }],
    ]
    for (const shifts of days) {
      const read = shiftsOfRows(shiftRowsOfDay({ shifts }))
      expect(read.problem).toBeNull()
      expect(shiftListProblem(read.shifts ?? [])).toBeNull()
      expect(read.shifts).toHaveLength(shifts.length)
    }
  })
})

describe('a change in the dialog, over the day as it is registered', () => {
  const DATE = '2026-12-14'
  type Day = { dates: string[]; own: number; stored?: DayTimes }
  /** The dialog after each step: rows are typed, and a number is the hours typed by hand. */
  const typed = (steps: (string | number)[], { dates = [DATE], own = 8, stored }: Partial<Day> = {}, from: DayEdit = UNCHANGED_DAY) =>
    steps.reduce<DayEdit>(
      (edit, step) =>
        typeof step === 'number'
          ? { ...edit, hours: String(step), counted: false }
          : editRows(edit, rows(step), { dates, hours: Number(edit.hours ?? own), stored }),
      from,
    )
  /** What the hours field shows. */
  const shown = (steps: (string | number)[], day: Partial<Day> = {}) => Number(typed(steps, day).hours ?? day.own ?? 8)
  // Eight hours in nine: an hour of break that nobody has said the time of.
  const office = { start_time: '08:00:00', end_time: '17:00:00', shifts: null }
  const split = {
    start_time: '12:00:00',
    end_time: '21:00:00',
    shifts: [{ start_time: '12:00:00', end_time: '16:00:00' }, { start_time: '17:00:00', end_time: '21:00:00' }],
  }

  it('counts the hours from the times, and lets them be lowered by hand', () => {
    const steps = ['12:00-', '12:00-16:00', '12:00-16:00 -', '12:00-16:00 17:00-21:00']
    expect(typed(steps)).toMatchObject({ hours: '8', counted: true })
    // Hours that are the times' own are left out: the server counts them for each date.
    const shifts = shiftsOfRows(rows('12:00-16:00 17:00-21:00')).shifts
    expect(sentOfEdit(typed(steps), 8)).toEqual({ shifts, problem: null })
    expect(sentOfEdit(typed([...steps, 7.5]), 7.5)).toEqual({ hours: 7.5, shifts, problem: null })
  })

  it('leaves the hours alone when no shift changed: an empty row more, half a time, or a row taken away again', () => {
    for (const steps of [['08:00-17:00 -'], ['08:00-17:00 -', '08:00-17:00'], ['08:00-17:00 18:00-'], ['08:00-', '08:00-17:00']]) {
      expect(typed(steps, { stored: office }), steps.join()).toMatchObject({ hours: null, counted: false })
    }
    expect(shown([7, '08:00-17:00 -'], { stored: office })).toBe(7)
    // Lowered by hand, and the same time typed once more.
    expect(shown(['12:00-21:00', 8, '12:00-', '12:00-21:00'])).toBe(8)
  })

  it('keeps a break without a time left out when the day gets another start or end', () => {
    expect(shown(['08:00-16:00'], { stored: office })).toBe(7)
    expect(shown(['08:00-18:00'], { stored: office })).toBe(9)
    expect(shown(['07:00-17:00'], { stored: office })).toBe(9)
    expect(shown(['08:00-', '08:00-16:00'], { stored: office })).toBe(7)
    // For many days as well, once the hours were lowered by hand.
    const week = { dates: ['2026-12-14', '2026-12-15', '2026-12-16'] }
    expect(shown(['08:00-17:00', 8, '08:00-16:00'], week)).toBe(7)
    expect(typed(['08:00-17:00', 8, '08:00-16:00'], week).counted).toBe(false)
    // Never down to nothing, which would take the day away.
    expect(shown(['08:00-09:00'], { stored: office })).toBe(1)
    // A stored end at midnight is the same midnight in the field, there and back.
    const late = { start_time: '16:00:00', end_time: '24:00:00', shifts: null }
    expect(shown(['16:00-23:00'], { stored: late, own: 7.5 })).toBe(6.5)
    expect(typed(['16:00-23:00', '16:00-00:00'], { stored: late, own: 7.5 }).hours).toBeNull()
  })

  it('counts anew when the break is said: a shift before it and one after', () => {
    expect(shown(['08:00-17:00 -', '08:00-12:00 -', '08:00-12:00 13:00-', '08:00-12:00 13:00-17:00'], { stored: office })).toBe(8)
    expect(shown(['08:00-12:00 12:30-17:00'], { stored: office })).toBe(8.5)
    expect(typed(['08:00-12:00 12:30-17:00'], { stored: office }).counted).toBe(true)
  })

  it('says how much break the hours leave out of the times', () => {
    const nine = shiftsOfRows(rows('08:00-17:00')).shifts!
    expect(untimedBreak([DATE], nine, 8)).toBe(1)
    expect(untimedBreak([DATE], nine, 9)).toBe(0)
    // More hours than the times is no break, and neither is a day that is being taken away.
    expect(untimedBreak([DATE], nine, 10)).toBe(0)
    expect(untimedBreak([DATE], nine, 0)).toBe(0)
    expect(untimedBreak([DATE], nine, NaN)).toBe(0)
    expect(untimedBreak([DATE], [], 8)).toBe(0)
  })

  it('goes back to the hours of the day when the times are taken away, or are its own again', () => {
    const cleared = typed(['17:00-21:00', '-'], { stored: split })
    expect(cleared).toMatchObject({ hours: null, counted: false })
    // The day had times and they were taken away: none is what is sent.
    expect(sentOfEdit(cleared, 8)).toEqual({ hours: 8, shifts: [], problem: null })
    expect(typed(['12:00-16:00', '12:00-16:00 17:00-21:00'], { stored: split })).toMatchObject({ hours: null, counted: false })
    // Typed for two days and cleared again: both keep the times they have.
    const both = typed(['12:00-17:00', '-'], { dates: [DATE, '2026-12-15'] })
    expect(both).toMatchObject({ hours: null, counted: false })
    expect(sentOfEdit(both, 8)).toEqual({ hours: 8, problem: null })
  })

  it('sends no times that nobody touched, whatever the calendar has read since', () => {
    expect(sentOfEdit(UNCHANGED_DAY, 8)).toEqual({ hours: 8, problem: null })
    // Typed and cleared before the day was read: the times it turned out to have were never shown.
    const early = typed(['12:00-17:00'])
    expect(sentOfEdit(typed(['-'], { stored: split }, early), 8)).toEqual({ hours: 8, problem: null })
  })

  it('shows the hours of an ordinary night when the clocks change on one of the dates', () => {
    const night = (...dates: string[]) => typed(['22:00-06:00'], { dates })
    // Summer time begins on 28 March 2027 and ends on 25 October 2026.
    expect(night('2027-03-27', '2027-03-28', '2027-03-29')).toMatchObject({ hours: '8', counted: true })
    expect(night('2026-10-24', '2026-10-25', '2026-10-26').hours).toBe('8')
    expect(night('2027-03-27').hours).toBe('7')
    expect(night('2026-10-24').hours).toBe('9')
  })

  it('says why a change cannot be sent yet', () => {
    expect(sentOfEdit(typed(['12:00-']), 8)).toEqual({ problem: 'half' })
    expect(sentOfEdit(typed(['17:00-20:00 10:00-13:00']), 8)).toEqual({ problem: 'order' })
  })
})
