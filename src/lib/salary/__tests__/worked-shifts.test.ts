import { describe, expect, it } from 'vitest'
import {
  hoursOnDates,
  sameShifts,
  sentHoursOn,
  shiftColumns,
  shiftHours,
  shiftListProblem,
  shiftSpans,
  shiftsOfDay,
  shiftsText,
  spansByDate,
  type WorkedShift,
} from '../worked-shifts'

/** '10:00-13:00 17:00-20:00' as shifts. */
const shifts = (text: string): WorkedShift[] =>
  text.split(' ').map((shift) => {
    const [start_time, end_time] = shift.split('-')
    return { start_time, end_time }
  })

const hours = (spans: Array<{ start: number; end: number }>) => spans.map(({ start, end }) => [start / 60, end / 60])

describe('shiftSpans', () => {
  it('puts each shift the first time the clock shows its start after the one before', () => {
    expect(hours(shiftSpans(shifts('10:00-13:00 17:00-20:00')))).toEqual([[10, 13], [17, 20]])
    // A night with a break, and one that ends at midnight.
    expect(hours(shiftSpans(shifts('22:00-02:00 02:30-06:00')))).toEqual([[22, 26], [26.5, 30]])
    expect(hours(shiftSpans(shifts('18:00-24:00 00:30-03:00')))).toEqual([[18, 24], [24.5, 27]])
    // Two shifts that touch.
    expect(hours(shiftSpans(shifts('12:00-16:00 16:00-20:00')))).toEqual([[12, 16], [16, 20]])
  })

  it('reads the same time twice as a whole day and night, as start_time and end_time always read', () => {
    expect(hours(shiftSpans(shifts('08:00-08:00')))).toEqual([[8, 32]])
  })
})

describe('shiftListProblem', () => {
  it('takes what can be one day of work', () => {
    for (const day of [
      '12:00-21:00',
      '22:00-06:00',
      '10:00-13:00 17:00-20:00',
      '22:00-02:00 02:30-06:00',
      '06:00-09:00 17:00-21:00 21:30-01:00',
      '16:00-24:00',
      // The end of one night and the start of the next: more than 24 hours from first to last, and 11.5 worked.
      '02:30-06:00 22:00-06:00',
      '06:00-12:00 14:00-23:00 01:00-07:00',
    ]) {
      expect(shiftListProblem(shifts(day)), day).toBeNull()
    }
  })

  it('refuses a list out of order or with an overlap instead of moving a shift to the next day', () => {
    // Read as it stands, 10:00 would be Sunday morning and the Saturday OB on the wrong date.
    expect(shiftListProblem(shifts('17:00-20:00 10:00-13:00'))).toMatchObject({ index: 1, message: expect.stringContaining('in the order they were worked') })
    expect(shiftListProblem(shifts('12:00-16:00 15:00-18:00'))).toMatchObject({ index: 1 })
    expect(shiftListProblem(shifts('18:00-22:00 06:00-10:00'))).toMatchObject({ index: 1, message: expect.stringContaining('its own work_date') })
  })

  it('takes a whole day that says so, as it is stored and answered', () => {
    expect(shiftListProblem(shifts('00:00-24:00'))).toBeNull()
    expect(shiftListProblem(shifts('00:00:00-24:00:00'))).toBeNull()
    expect(shiftListProblem(shifts('00:00-00:00'))).toMatchObject({ index: 0 })
  })

  it('refuses more shifts than a day can be stored with', () => {
    const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
    const quarters = (count: number) => Array.from({ length: count }, (_, i) => ({ start_time: clock(i * 20), end_time: clock(i * 20 + 15) }))
    expect(shiftListProblem(quarters(24))).toBeNull()
    expect(shiftListProblem(quarters(25))).toMatchObject({ index: 24, message: 'A day is at most 24 shifts.' })
  })

  it('refuses a shift without a length and more than 24 hours of work', () => {
    expect(shiftListProblem(shifts('12:00-12:00'))).toMatchObject({ index: 0, message: expect.stringContaining('start and end at the same time') })
    expect(shiftListProblem(shifts('00:00-12:00 12:30-23:00 23:30-04:00'))).toMatchObject({ index: 2, message: expect.stringContaining('at most 24 hours') })
  })

  it('takes the same time twice as a day and a night where the hours are said beside it', () => {
    expect(shiftListProblem(shifts('08:00-08:00'), true)).toBeNull()
    // Beside another shift it is still one without a length.
    expect(shiftListProblem(shifts('08:00-08:00 10:00-12:00'), true)).toMatchObject({ index: 0 })
  })
})

describe('spansByDate', () => {
  it('puts every minute on the date it was worked', () => {
    const [night] = [shiftSpans(shifts('22:00-02:00 02:30-06:00'))]
    expect(spansByDate('2026-12-31', night)).toEqual([
      { date: '2026-12-31', start: 1320, end: 1440 },
      { date: '2027-01-01', start: 0, end: 120 },
      { date: '2027-01-01', start: 150, end: 360 },
    ])
    // Up to midnight is one date, by either way of writing it.
    for (const day of ['18:00-24:00', '18:00-00:00']) {
      expect(spansByDate('2026-12-19', shiftSpans(shifts(day)))).toEqual([{ date: '2026-12-19', start: 1080, end: 1440 }])
    }
  })
})

describe('the nights the clocks change', () => {
  // Summer time ends on 25 October 2026 and begins on 29 March: 02:00 to 03:00 comes twice, or not at all.
  const [OCTOBER, MARCH] = ['2026-10-24', '2026-03-28']

  it('counts the time that passed', () => {
    expect(shiftHours(MARCH, shifts('22:00-06:00'))).toBe(7)
    expect(shiftHours(OCTOBER, shifts('22:00-06:00'))).toBe(9)
    // The hour is worked twice, on its own date and at its own time on the clock.
    expect(spansByDate(OCTOBER, shiftSpans(shifts('22:00-06:00')))).toEqual([
      { date: '2026-10-24', start: 1320, end: 1440 },
      { date: '2026-10-25', start: 0, end: 180 },
      { date: '2026-10-25', start: 120, end: 360 },
    ])
    expect(spansByDate(MARCH, shiftSpans(shifts('22:00-06:00')))).toEqual([
      { date: '2026-03-28', start: 1320, end: 1440 },
      { date: '2026-03-29', start: 0, end: 120 },
      { date: '2026-03-29', start: 180, end: 360 },
    ])
  })

  it('reads a break in October as long as the clock shows', () => {
    for (const [night, hours] of [
      ['22:00-02:00 02:30-06:00', 8.5],
      ['22:00-02:30 03:00-06:00', 8.5],
      ['22:00-02:15 02:45-06:00', 8.5],
      ['22:00-01:30 02:15-06:00', 8.25],
      ['22:00-02:00 03:00-06:00', 8],
      ['22:00-02:10 02:20-02:40 02:50-06:00', 8.67],
      // From before the hour to after it: the break was four hours, not three.
      ['22:00-01:00 04:00-06:00', 5],
    ] as const) {
      expect(shiftHours(OCTOBER, shifts(night)), night).toBe(hours)
    }
  })

  it('reads work that starts or ends inside the hour as the shorter of what it can be', () => {
    for (const [work, hours] of [['01:00-02:30', 1.5], ['02:30-06:00', 3.5], ['02:15-02:45', 0.5], ['02:00-10:00', 8]] as const) {
      expect(shiftHours('2026-10-25', shifts(work)), work).toBe(hours)
    }
    expect(shiftHours(OCTOBER, shifts('18:00-02:00'))).toBe(8)
    // 03:00 comes once, after both.
    expect(shiftHours(OCTOBER, shifts('22:00-03:00'))).toBe(6)
  })

  it('gives the extra hour in October only to work that goes on through it', () => {
    for (const [day, hours] of [
      // The end of one night and an evening the same date: nobody worked between them.
      ['00:00-02:00 17:00-23:00', 8],
      ['01:00-02:30 17:00-23:00', 7.5],
      ['00:00-01:00 06:00-10:00', 5],
      // The night goes on, whatever comes later that day.
      ['00:00-06:00 17:00-23:00', 13],
      ['00:00-02:00 02:30-06:00 17:00-23:00', 12.5],
    ] as const) {
      expect(shiftHours('2026-10-25', shifts(day)), day).toBe(hours)
    }
    expect(spansByDate('2026-10-25', shiftSpans(shifts('00:00-02:00 17:00-23:00')))).toEqual([
      { date: '2026-10-25', start: 0, end: 120 },
      { date: '2026-10-25', start: 1020, end: 1380 },
    ])
    // The day before, an evening shift and then the night.
    expect(shiftHours(OCTOBER, shifts('10:00-14:00 22:00-06:00'))).toBe(13)
  })

  it('has no time between 02:00 and 03:00 in March', () => {
    for (const [night, hours] of [['22:00-02:00 02:30-06:00', 7], ['22:00-02:30', 4], ['22:00-01:30 03:30-06:00', 6]] as const) {
      expect(shiftHours(MARCH, shifts(night)), night).toBe(hours)
    }
    expect(shiftHours('2026-03-29', shifts('02:00-03:00'))).toBe(0)
  })
})

describe('shiftHours', () => {
  it('adds the shifts up and leaves out the time between them', () => {
    expect(shiftHours('2026-12-19', shifts('12:00-16:00 17:00-21:00'))).toBe(8)
    expect(shiftHours('2026-12-19', shifts('22:00-02:00 02:30-06:00'))).toBe(7.5)
    expect(shiftHours('2026-12-19', shifts('08:00-15:20'))).toBe(7.33)
  })
})

describe('the hours of several dates sent alike', () => {
  const night = shifts('22:00-06:00')
  // Summer time begins on 28 March 2027, at 02:00 that night.
  const dates = ['2027-03-26', '2027-03-27', '2027-03-28']
  const on = (sent: { dates: string[]; hours?: number; shifts?: WorkedShift[] }) => sent.dates.map((date) => sentHoursOn(date, sent))

  it('are an ordinary night, and on one date its own', () => {
    expect(hoursOnDates(dates, night)).toBe(8)
    expect(hoursOnDates(['2027-03-27'], night)).toBe(7)
    expect(hoursOnDates(['2026-10-24', '2026-10-25'], shifts('22:00-02:00 02:30-06:00'))).toBe(7.5)
  })

  it('have an hour more or less the night the clocks change, with and without a break left out', () => {
    expect(on({ dates, shifts: night })).toEqual([8, 7, 8])
    expect(on({ dates, shifts: night, hours: 7.5 })).toEqual([7.5, 6.5, 7.5])
    expect(on({ dates: ['2026-10-24', '2026-10-25'], shifts: night, hours: 7.5 })).toEqual([8.5, 7.5])
    // One date is said as it is.
    expect(on({ dates: ['2027-03-27'], shifts: night, hours: 6.5 })).toEqual([6.5])
  })

  it('stand as they were sent without shifts, and where the hour would leave none or more than a day', () => {
    expect(on({ dates, hours: 7.5 })).toEqual([7.5, 7.5, 7.5])
    expect(on({ dates, shifts: [], hours: 7.5 })).toEqual([7.5, 7.5, 7.5])
    expect(on({ dates })).toEqual([undefined, undefined, undefined])
    expect(on({ dates, shifts: night, hours: 0.5 })).toEqual([0.5, 0.5, 0.5])
    expect(on({ dates: ['2026-10-24', '2026-10-25'], shifts: shifts('08:00-08:00'), hours: 24 })).toEqual([24, 24])
  })
})

describe('a day as it is stored and read', () => {
  it('stores several shifts with the first start and the last end beside them', () => {
    expect(shiftColumns({ shifts: shifts('12:00-16:00 17:00-21:00') })).toEqual({
      start_time: '12:00:00',
      end_time: '21:00:00',
      shifts: [
        { start_time: '12:00:00', end_time: '16:00:00' },
        { start_time: '17:00:00', end_time: '21:00:00' },
      ],
    })
  })

  it('stores one shift one way, whichever way it was sent', () => {
    expect(shiftColumns({ shifts: shifts('22:00-06:00') })).toEqual({ start_time: '22:00:00', end_time: '06:00:00', shifts: null })
    expect(shiftColumns({ start_time: '22:00', end_time: '06:00' })).toEqual({ start_time: '22:00', end_time: '06:00', shifts: null })
    expect(shiftColumns({})).toEqual({ start_time: null, end_time: null, shifts: null })
  })

  it('is said to a person as its shifts, without seconds', () => {
    expect(shiftsText({ start_time: '08:00:00', end_time: '17:00:00', shifts: shifts('08:00:00-12:00:00 13:00:00-17:00:00') })).toBe('08:00-12:00, 13:00-17:00')
    expect(shiftsText({ start_time: '22:00:00', end_time: '06:00:00', shifts: null })).toBe('22:00-06:00')
    expect(shiftsText({ start_time: null, end_time: null })).toBe('')
  })

  it('is the same day when the shifts are the same, however they are written', () => {
    const [stored, sent] = [{ start_time: '08:00:00', end_time: '16:00:00', shifts: null }, { shifts: shifts('08:00-16:00') }]
    expect(sameShifts(stored, sent)).toBe(true)
    // The same first start and last end with a break in between is another day, and so is one without times.
    expect(sameShifts(stored, { ...stored, shifts: shifts('08:00:00-12:00:00 12:30:00-16:00:00') })).toBe(false)
    expect(sameShifts(stored, { ...stored, start_time: '08:00:30' })).toBe(false)
    expect(sameShifts(stored, {})).toBe(false)
    expect(sameShifts({}, { start_time: null, end_time: null, shifts: [] })).toBe(true)
  })

  it('answers a list whatever is stored', () => {
    expect(shiftsOfDay({ start_time: '22:00:00', end_time: '06:00:00', shifts: null })).toEqual([{ start_time: '22:00:00', end_time: '06:00:00' }])
    expect(shiftsOfDay({ start_time: null, end_time: null, shifts: null })).toEqual([])
    expect(shiftsOfDay({ start_time: '12:00:00', end_time: '21:00:00', shifts: shifts('12:00:00-16:00:00 17:00:00-21:00:00') })).toHaveLength(2)
  })
})
