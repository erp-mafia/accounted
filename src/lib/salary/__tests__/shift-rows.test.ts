import { describe, expect, it } from 'vitest'
import { shiftColumns, shiftListProblem, type WorkedShift } from '../worked-shifts'
import {
  editHours,
  editRows,
  emptyShiftRow,
  hoursOfEdit,
  sentOfEdit,
  shiftRowsOfDay,
  shiftsOfRows,
  UNCHANGED_DAY,
  untimedBreak,
  type DayEdit,
  type OpenDays,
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

describe('the hours in the dialog', () => {
  const MONDAY = '2026-12-14'
  /** One day as it is registered; '-' has no times. */
  const registered = (times: string, hours: number): OpenDays => ({
    dates: [MONDAY],
    stored: { hours, ...shiftColumns({ shifts: shiftsOfRows(rows(times)).shifts }) },
    scheduled: 8,
  })
  const notRegistered = (...dates: string[]): OpenDays => ({ dates: dates.length > 0 ? dates : [MONDAY], scheduled: 8 })
  type Step = string | number
  /** The dialog after each step: a text is the rows as they stand then, a number the hours typed by hand. */
  const after = (steps: Step[], day: OpenDays, from: DayEdit = UNCHANGED_DAY): DayEdit =>
    steps.reduce<DayEdit>((edit, step) => (typeof step === 'number' ? editHours(edit, String(step), day) : editRows(edit, rows(step), day)), from)
  const shown = (day: OpenDays, ...steps: Step[]): number => Number(hoursOfEdit(after(steps, day), day))
  // Eight hours in nine: an hour of break that nobody has said the time of.
  const office = registered('08:00-17:00', 8)
  const split = registered('12:00-16:00 17:00-21:00', 8)
  const week = notRegistered('2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18')

  it('are the times, until somebody says others', () => {
    expect(shown(notRegistered())).toBe(8)
    expect(shown(notRegistered(), '12:00-17:00')).toBe(5)
    expect(shown(notRegistered(), '12:00-16:00 17:00-20:30')).toBe(7.5)
    expect(shown(notRegistered(), '12:00-17:00', '-')).toBe(8)
    expect(shown(notRegistered(), '08:00-08:00')).toBe(24)
  })

  it('leave the break out when a registered day gets another start or end', () => {
    expect(shown(office)).toBe(8)
    expect(shown(office, '08:00-16:00')).toBe(7)
    expect(shown(office, '08:00-18:00')).toBe(9)
    expect(shown(office, '07:00-17:00')).toBe(9)
    // For many days as well, once the hours were lowered over the times.
    expect(shown(week, '08:00-17:00', 8, '08:00-16:00')).toBe(7)
    // Never down to nothing, which would take the day away.
    expect(shown(office, '08:00-09:00')).toBe(1)
    // A stored end at midnight is the same midnight in the field.
    expect(shown(registered('16:00-24:00', 7.5), '16:00-23:00')).toBe(6.5)
    expect(shown(registered('16:00-24:00', 7.5), '16:00-23:00', '16:00-00:00')).toBe(7.5)
  })

  it('stop leaving the break out as the times say when it was', () => {
    expect(shown(office, '08:00-12:00 13:00-17:00')).toBe(8)
    // Half of it said, half of it still left out.
    expect(shown(office, '08:00-12:00 12:30-17:00')).toBe(8)
    expect(untimedBreak(office, shiftsOfRows(rows('08:00-12:00 12:30-17:00')).shifts!, 8)).toBe(0.5)
    expect(shown(office, '08:00-11:00 13:00-17:00')).toBe(7)
    expect(shown(registered('22:00-06:00', 7.5), '22:00-02:00 02:30-06:00')).toBe(7.5)
    // Late, but as long as the break that was left out; twenty minutes are 0.33 hours.
    expect(shown(office, '08:00-13:30 14:30-17:00')).toBe(8)
    expect(shown(registered('08:00-17:00', 8.67), '08:00-13:30 13:50-17:00')).toBe(8.67)
    // Taken away again, it is left out as before.
    expect(shown(office, '08:00-12:00 13:00-17:00', '08:00-16:00')).toBe(7)
  })

  it('keep leaving it out when the gap is before an extra shift, or a break that had its time and was moved', () => {
    expect(shown(office, '08:00-17:00 18:00-19:00')).toBe(9)
    expect(shown(office, '05:00-06:00 08:00-17:00')).toBe(9)
    // Six hours in a row are left of the day, and nobody works those without a break.
    expect(shown(office, '11:00-17:00 18:00-20:00')).toBe(7)
    expect(shown(office, '08:00-16:00 18:00-19:00')).toBe(8)
    const short = registered('08:00-13:00', 4.5)
    expect(shown(short, '08:00-13:00 15:00-17:00')).toBe(6.5)
    expect(shown(short, '05:00-06:00 08:00-13:00 15:00-17:00')).toBe(7.5)
    const lunch = registered('08:00-12:00 13:00-17:00', 7.5)
    expect(shown(lunch, '08:00-12:00 13:00-17:00 18:00-19:00')).toBe(8.5)
    expect(shown(lunch, '08:00-12:30 13:30-17:00')).toBe(7.5)
    expect(shown(lunch, '08:00-12:00 13:30-17:00')).toBe(7.5)
  })

  it('keep leaving it out when the gap is time off, which is longer than the break', () => {
    // Six hours in a row are left, and nobody works those without one.
    expect(shown(office, '08:00-14:00 16:00-17:00')).toBe(6)
    expect(shown(office, '08:00-09:00 11:00-17:00')).toBe(6)
    // A split day that goes on later in the evening, or stops earlier before it.
    const evening = registered('07:00-13:00 17:00-21:00', 9.5)
    expect(shown(evening, '07:00-13:00 18:00-21:00')).toBe(8.5)
    expect(shown(evening, '07:00-12:00 17:00-21:00')).toBe(8.5)
    expect(shown(registered('08:00-12:00 13:00-17:00', 7.5), '08:00-12:00 14:00-17:00')).toBe(6.5)
    // A long lunch is the break: the day was one shift, and both that are left can be worked without one.
    expect(shown(office, '08:00-12:00 14:00-17:00')).toBe(7)
  })

  it('keep leaving it out when a day cut short has a shift at another time: the dialog then says so', () => {
    expect(shown(office, '08:00-13:00 18:00-20:00')).toBe(6)
    expect(shown(office, '05:00-07:00 12:00-17:00')).toBe(6)
    expect(untimedBreak(office, shiftsOfRows(rows('08:00-13:00 18:00-20:00')).shifts!, 6)).toBe(1)
  })

  it('take the gap as the break when the day is another time of the day', () => {
    for (const moved of ['13:00-17:00 18:00-22:00', '14:00-18:00 19:00-23:00', '12:00-17:00 18:00-21:00', '06:00-10:00 18:00-22:00']) {
      expect(shown(office, moved), moved).toBe(8)
      expect(shown(week, '08:00-17:00', 8, moved), moved).toBe(8)
    }
    expect(shown(office, '13:00-17:00 18:00-23:00')).toBe(9)
    expect(shown(registered('22:00-06:00', 7.5), '14:00-18:00 18:30-22:00')).toBe(7.5)
    // Without a gap, or with only the one the day had, nobody has said it.
    expect(shown(office, '13:00-22:00')).toBe(8)
    expect(shown(registered('08:00-12:00 13:00-17:00', 7.5), '13:00-17:00 18:00-22:00')).toBe(7.5)
  })

  it('stand as they were typed before the times, as long as the times hold them', () => {
    expect(shown(week, 7.5, '08:00-16:00')).toBe(7.5)
    expect(shown(week, 7.5, '08:00-13:00')).toBe(5)
    expect(shown(office, 7, '08:00-16:00')).toBe(7)
    expect(shown(office, 9, '08:00-18:00')).toBe(9)
    expect(shown(office, 7, '08:00-18:00', '08:00-17:00')).toBe(7)
    expect(shown(office, 7, '08:00-17:00 -')).toBe(7)
    // More than the times hold stands too, while nobody changes them.
    expect(shown(office, 10, '08:00-17:00 -')).toBe(10)
    // Registered without times: they are the day's hours, and the times come to them.
    expect(shown(registered('-', 7.5), '16:00-00:00')).toBe(7.5)
    expect(shown(registered('-', 7.5), '16:00-20:00')).toBe(4)
  })

  it('go back to those of the day when its times are taken away, or are its own again', () => {
    expect(shown(split, '17:00-21:00')).toBe(4)
    expect(shown(split, '17:00-21:00', '-')).toBe(8)
    expect(shown(split, '12:00-16:00', '12:00-16:00 17:00-21:00')).toBe(8)
    expect(shown(notRegistered(), '12:00-21:00', 8, '12:00-', '12:00-21:00')).toBe(8)
  })

  it('go by what stands in the dialog, not by the way there', () => {
    const days = [notRegistered(), week, office, split, registered('17:00-02:00', 8), registered('23:00-07:00', 7), registered('-', 7.5)]
    const ends = ['08:00-16:00', '18:00-02:00', '23:00-06:00', '12:00-16:00 17:00-20:00', '08:00-17:00', '-']
    // A browser shows 01:00 on the way from 17:00 to 18:00.
    const ways = [['01:00-02:00'], ['-'], ['08:00-', '-16:00'], ['00:00-00:00', '10:00-10:05'], ['08:00-12:00 13:00-17:00', '-']]
    for (const day of days) {
      for (const end of ends) {
        for (const before of [[], [7]]) {
          const straight = shown(day, ...before, end)
          for (const way of ways) expect(shown(day, ...before, ...way, end), [...before, ...way, end].join(' > ')).toBe(straight)
        }
      }
    }
    expect(shown(registered('17:00-02:00', 8), '01:00-02:00', '18:00-02:00')).toBe(7)
    expect(shown(registered('23:00-07:00', 7), '23:00-00:00', '23:00-06:00')).toBe(6)
  })

  it('are those of the day it turned out to be, when it is read after its times were typed', () => {
    const early = after(['08:00-16:00'], notRegistered())
    expect(hoursOfEdit(early, notRegistered())).toBe('8')
    expect(hoursOfEdit(early, office)).toBe('7')
  })

  it('are an ordinary night for many dates, and its own for one', () => {
    // Summer time begins on 28 March 2027 and ends on 25 October 2026.
    expect(shown(notRegistered('2027-03-27', '2027-03-28', '2027-03-29'), '22:00-06:00')).toBe(8)
    expect(shown(notRegistered('2026-10-24', '2026-10-25'), '22:00-06:00')).toBe(8)
    expect(shown(notRegistered('2027-03-27'), '22:00-06:00')).toBe(7)
    expect(shown(notRegistered('2026-10-24'), '22:00-06:00')).toBe(9)
    // 02:00 to 03:00 is not there that night in March, so a gap over it says nothing of the break.
    const march: OpenDays = { ...registered('22:00-01:00 01:30-06:00', 6), dates: ['2027-03-27'] }
    expect(shown(march, '22:00-02:00 03:00-06:00')).toBe(6.5)
    expect(shown(march, '22:00-00:00 00:30-01:00 01:30-06:00')).toBe(6)
    // Registered only over the hour that is not there, and then as another time.
    expect(shown({ ...registered('02:00-03:00', 1), dates: ['2027-03-28'] }, '05:00-07:00')).toBe(2)
  })

  it('leave an emptied field empty, and count the times when some are typed', () => {
    const emptied = editHours(UNCHANGED_DAY, '', office)
    expect(hoursOfEdit(emptied, office)).toBe('')
    expect(hoursOfEdit(after(['08:00-16:00'], office, emptied), office)).toBe('8')
  })

  it('say how much break they leave out of the times', () => {
    const nine = shiftsOfRows(rows('08:00-17:00')).shifts!
    expect(untimedBreak(office, nine, 8)).toBe(1)
    expect(untimedBreak(office, nine, 9)).toBe(0)
    // More hours than the times is no break, and neither is a day that is being taken away.
    expect(untimedBreak(office, nine, 10)).toBe(0)
    expect(untimedBreak(office, nine, 0)).toBe(0)
    expect(untimedBreak(office, nine, NaN)).toBe(0)
    expect(untimedBreak(office, [], 8)).toBe(0)
  })

  it('are sent with the times somebody changed, and without those nobody did', () => {
    const { shifts } = shiftsOfRows(rows('08:00-16:00'))
    expect(sentOfEdit(UNCHANGED_DAY, 8)).toEqual({ hours: 8, problem: null })
    expect(sentOfEdit(after([7.5], office), 7.5)).toEqual({ hours: 7.5, problem: null })
    expect(sentOfEdit(after(['08:00-16:00'], office), 7)).toEqual({ hours: 7, shifts, problem: null })
    // The day had times and they were taken away: none is what is sent.
    expect(sentOfEdit(after(['-'], split), 8)).toEqual({ hours: 8, shifts: [], problem: null })
    // Typed for many days and cleared again: each keeps the times it has.
    expect(sentOfEdit(after(['12:00-17:00', '-'], week), 8)).toEqual({ hours: 8, problem: null })
    // Typed and cleared before the day was read: the times it turned out to have were never shown.
    expect(sentOfEdit(after(['-'], split, after(['12:00-17:00'], notRegistered())), 8)).toEqual({ hours: 8, problem: null })
    expect(sentOfEdit(after(['12:00-'], office), 8)).toEqual({ problem: 'half' })
    expect(sentOfEdit(after(['17:00-20:00 10:00-13:00'], office), 8)).toEqual({ problem: 'order' })
  })
})
