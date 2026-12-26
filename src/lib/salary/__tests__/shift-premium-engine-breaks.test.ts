/**
 * What a break, two shifts and a day without times do to the premium. The
 * numbers are an hourly wage of 160 kr with the retail agreement's 100 % OB on
 * Saturdays after 12:00 and on Sundays (Detaljhandelsavtalet 8.1), so an OB
 * hour is 160 kr. 2026-12-19 is a Saturday, 2026-12-20 a Sunday.
 */
import { describe, expect, it } from 'vitest'
import type { ShiftPremiumRule } from '@/types'
import { computePremiums, type WorkedDayShift } from '../shift-premium-engine'

function rule(id: string, fields: Partial<ShiftPremiumRule>): ShiftPremiumRule {
  return {
    id,
    company_id: 'co-1',
    name: '',
    applies_to_all_employees: true,
    applies_to_employee_ids: [],
    day_of_week: [1, 2, 3, 4, 5, 6, 7],
    start_time: '00:00',
    end_time: '00:00',
    amount_form: 'percent_of_hourly',
    premium_percent: 100,
    monthly_divisor: null,
    sek_per_hour: null,
    hourly_divisor: null,
    valid_from: null,
    valid_to: null,
    item_type: 'ob_weekend',
    priority: 0,
    is_active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    created_by: null,
    ...fields,
  }
}

const RETAIL = [
  rule('evening-50', { day_of_week: [1, 2, 3, 4, 5], start_time: '18:15', end_time: '20:00', premium_percent: 50, item_type: 'ob_weekday_evening' }),
  rule('evening-70', { day_of_week: [1, 2, 3, 4, 5], start_time: '20:00', end_time: '00:00', premium_percent: 70, item_type: 'ob_weekday_evening' }),
  rule('saturday', { day_of_week: [6], start_time: '12:00', end_time: '00:00' }),
  rule('sunday', { day_of_week: [7] }),
]

const SATURDAY = '2026-12-19'
const SUNDAY = '2026-12-20'
const MONDAY = '2026-12-21'

function priced(day: WorkedDayShift, rules = RETAIL) {
  const { lines, daysToCheck } = computePremiums({ employeeId: 'emp-1', baseHourlyRate: 160, workedDays: [day], rules })
  return {
    hours: lines.reduce((sum, line) => sum + line.hours, 0),
    amount: lines.reduce((sum, line) => sum + line.amount, 0),
    check: daysToCheck.map((entry) => entry.reason),
  }
}

describe('a break', () => {
  it('gets no premium when the shifts say when it was', () => {
    const shifts = [
      { start_time: '12:00', end_time: '16:00' },
      { start_time: '17:00', end_time: '21:00' },
    ]
    expect(priced({ work_date: SATURDAY, hours: 8, start_time: '12:00', end_time: '21:00', shifts })).toEqual({ hours: 8, amount: 1280, check: [] })
  })

  it('counts at most the hours worked when only the times around it are known', () => {
    // All nine hours are OB time, so the break was too: nobody has to be asked.
    expect(priced({ work_date: SATURDAY, hours: 8, start_time: '12:00', end_time: '21:00' })).toEqual({ hours: 8, amount: 1280, check: [] })
    expect(priced({ work_date: SATURDAY, hours: 1, start_time: '12:00', end_time: '23:00' })).toEqual({ hours: 1, amount: 160, check: [] })
  })

  it('names the day when the premium depends on where the break was', () => {
    // 10-19 with one hour off: seven OB hours if it was before noon, six if after.
    expect(priced({ work_date: SATURDAY, hours: 8, start_time: '10:00', end_time: '19:00' })).toEqual({ hours: 7, amount: 1120, check: ['break_not_placed'] })
    // Told where it was, the day is certain either way.
    const before = [{ start_time: '10:00', end_time: '11:00' }, { start_time: '12:00', end_time: '19:00' }]
    const after = [{ start_time: '10:00', end_time: '14:00' }, { start_time: '15:00', end_time: '19:00' }]
    expect(priced({ work_date: SATURDAY, hours: 8, shifts: before })).toEqual({ hours: 7, amount: 1120, check: [] })
    expect(priced({ work_date: SATURDAY, hours: 8, shifts: after })).toEqual({ hours: 6, amount: 960, check: [] })
  })

  it('gives up the lowest premium first', () => {
    // Monday 18:15-22:00 is 1.75 h at 50 % and 2 h at 70 %; 0.75 h of it was a break.
    const { lines, daysToCheck } = computePremiums({
      employeeId: 'emp-1',
      baseHourlyRate: 160,
      workedDays: [{ work_date: MONDAY, hours: 3, start_time: '18:15', end_time: '22:00' }],
      rules: RETAIL,
    })
    expect(lines.map((line) => [line.sourceRuleId, line.hours, line.amount])).toEqual([
      ['evening-50', 1, 80],
      ['evening-70', 2, 224],
    ])
    expect(daysToCheck).toEqual([{ workDate: MONDAY, reason: 'break_not_placed' }])
  })

  it('names a break of a quarter also when the hours were rounded up to hundredths', () => {
    // 10:00-18:25 is 8 h 25 min; ten to noon has no OB, so a quarter off matters.
    expect(priced({ work_date: SATURDAY, hours: 8.17, start_time: '10:00', end_time: '18:25' }).check).toEqual(['break_not_placed'])
    expect(priced({ work_date: SATURDAY, hours: 8.33, start_time: '10:00', end_time: '18:25' }).check).toEqual([])
  })

  it('does not ask about a day without a premium, nor about hours that were only rounded', () => {
    expect(priced({ work_date: MONDAY, hours: 8, start_time: '08:00', end_time: '17:00' })).toEqual({ hours: 0, amount: 0, check: [] })
    // 09:55-19:05 is five minutes over nine hours: rounded punches, no break.
    expect(priced({ work_date: SATURDAY, hours: 9, start_time: '09:55', end_time: '19:00' })).toEqual({ hours: 7, amount: 1120, check: [] })
    // Hours in hundredths are not whole minutes: 7.36 is 7.36, not the 7.37 of 442 minutes.
    expect(priced({ work_date: SUNDAY, hours: 7.36, start_time: '08:00', end_time: '17:00' })).toEqual({ hours: 7.36, amount: 1177.6, check: [] })
    // 440 minutes stored as 7.33 hours is the whole shift.
    expect(priced({ work_date: SATURDAY, hours: 7.33, start_time: '12:00', end_time: '19:20' })).toEqual({ hours: 7.33, amount: 1172.8, check: [] })
  })
})

describe('two shifts on one date', () => {
  const shifts = [
    { start_time: '10:00', end_time: '13:00' },
    { start_time: '17:00', end_time: '20:00' },
  ]

  it('pays each and not the hours between them', () => {
    // 12-13 and 17-20 are OB: four hours, not the eight from 12 to 20.
    expect(priced({ work_date: SATURDAY, hours: 6, start_time: '10:00', end_time: '20:00', shifts })).toEqual({ hours: 4, amount: 640, check: [] })
  })

  it('stops at the hours and names the day when only the first start and the last end are known', () => {
    expect(priced({ work_date: SATURDAY, hours: 6, start_time: '10:00', end_time: '20:00' })).toEqual({ hours: 6, amount: 960, check: ['break_not_placed'] })
  })

  it('reads a night with a break as one night over midnight', () => {
    // Saturday 22-02 and 02:30-06: OB on both dates, two and six hours less the half hour off.
    const night = [
      { start_time: '22:00', end_time: '02:00' },
      { start_time: '02:30', end_time: '06:00' },
    ]
    expect(priced({ work_date: SATURDAY, hours: 7.5, shifts: night })).toEqual({ hours: 7.5, amount: 1200, check: [] })
    // Sunday to Monday: only the two hours before midnight.
    expect(priced({ work_date: SUNDAY, hours: 7.5, shifts: night })).toEqual({ hours: 2, amount: 320, check: [] })
  })
})

describe('hours the times do not cover', () => {
  const night = [rule('night', { start_time: '22:00', end_time: '06:00' })]

  it('get no premium, and the day is named when they could have had one', () => {
    // 02-06 and 22-02:30 known only as 02-06 with 8.5 hours: none of the 4.5 OB hours is in it.
    expect(priced({ work_date: SATURDAY, hours: 8.5, start_time: '02:00', end_time: '06:00' })).toEqual({ hours: 0, amount: 0, check: ['hours_without_times'] })
    // Told when they were, the day is certain.
    const shifts = [{ start_time: '02:00', end_time: '06:00' }, { start_time: '22:00', end_time: '02:30' }]
    expect(priced({ work_date: SATURDAY, hours: 8.5, shifts })).toEqual({ hours: 4.5, amount: 720, check: [] })
    // A Tuesday with the end of one night and the start of the next.
    const nights = [{ start_time: '02:30', end_time: '06:00' }, { start_time: '22:00', end_time: '06:00' }]
    expect(priced({ work_date: '2026-12-15', hours: 11.5, shifts: nights }, night)).toEqual({ hours: 11.5, amount: 1840, check: [] })
  })

  it('are asked about on the date the work ran into as well', () => {
    // Friday 20:00 to 01:00 with seven hours: the rest may have been Friday evening or Saturday.
    expect(priced({ work_date: '2026-12-18', hours: 7, start_time: '08:00', end_time: '13:00' }, [rule('saturday', { day_of_week: [6] })]).check).toEqual([])
    expect(priced({ work_date: '2026-12-18', hours: 7, start_time: '20:00', end_time: '01:00' }, [rule('saturday', { day_of_week: [6] })])).toEqual({ hours: 1, amount: 160, check: ['hours_without_times'] })
  })

  it('are not asked about where the date has no premium to miss, nor when the hours were only rounded', () => {
    expect(priced({ work_date: MONDAY, hours: 9, start_time: '08:00', end_time: '16:00' }, [rule('saturday', { day_of_week: [6] })])).toEqual({ hours: 0, amount: 0, check: [] })
    expect(priced({ work_date: SATURDAY, hours: 8, start_time: '08:00', end_time: '15:50' })).toEqual({ hours: 3.83, amount: 612.8, check: [] })
  })
})

describe('the nights the clocks change', () => {
  it('pays the hours that passed, and asks about no break that was not there', () => {
    // Saturday 22:00 to Sunday 06:00 is seven hours in March and nine in October.
    expect(priced({ work_date: '2026-03-28', hours: 7, start_time: '22:00', end_time: '06:00' })).toEqual({ hours: 7, amount: 1120, check: [] })
    expect(priced({ work_date: '2026-10-24', hours: 9, start_time: '22:00', end_time: '06:00' })).toEqual({ hours: 9, amount: 1440, check: [] })
    const night = [{ start_time: '22:00', end_time: '02:00' }, { start_time: '02:30', end_time: '06:00' }]
    expect(priced({ work_date: '2026-10-24', hours: 8.5, shifts: night })).toEqual({ hours: 8.5, amount: 1360, check: [] })
  })

  it('names the day when the hours say that the clock passed 02:00 to 03:00 twice and the times do not', () => {
    // 22:00 to 02:30 is four and a half hours, or five and a half.
    expect(priced({ work_date: '2026-10-24', hours: 5.5, start_time: '22:00', end_time: '02:30' })).toEqual({ hours: 4.5, amount: 720, check: ['hours_without_times'] })
    expect(priced({ work_date: '2026-10-24', hours: 4.5, start_time: '22:00', end_time: '02:30' })).toEqual({ hours: 4.5, amount: 720, check: [] })
  })

  it('pays the hour that comes twice by its own time on the clock', () => {
    // Night OB until 02:30 and another rate after it: each half of the hour was worked twice.
    const night = [
      rule('until', { start_time: '22:00', end_time: '02:30', premium_percent: 100 }),
      rule('after', { start_time: '02:30', end_time: '06:00', premium_percent: 50 }),
    ]
    const { lines } = computePremiums({
      employeeId: 'emp-1',
      baseHourlyRate: 160,
      workedDays: [{ work_date: '2026-10-24', hours: 9, start_time: '22:00', end_time: '06:00' }],
      rules: night,
    })
    expect(Object.fromEntries(lines.map((line) => [line.sourceRuleId, line.hours]))).toEqual({ until: 5, after: 4 })
  })
})

describe('a day without times', () => {
  it('counts its own hours where every minute of the date pays the same', () => {
    expect(priced({ work_date: SUNDAY, hours: 4 })).toEqual({ hours: 4, amount: 640, check: [] })
    // More than the assumed 08-17 as well: whenever it was, it was Sunday.
    expect(priced({ work_date: SUNDAY, hours: 10 })).toEqual({ hours: 10, amount: 1600, check: [] })
  })

  it('asks what the minutes pay and not which rule pays them', () => {
    // The same krona amount before and after noon, whichever id comes first: any ten hours of the day pay it.
    const half = (id: string, start_time: string, end_time: string) =>
      rule(id, { start_time, end_time, amount_form: 'sek_per_hour', sek_per_hour: 27.59, premium_percent: null })
    for (const [morning, afternoon] of [['a', 'b'], ['b', 'a']]) {
      const rules = [half(morning, '00:00', '12:00'), half(afternoon, '12:00', '00:00')]
      const day = priced({ work_date: SUNDAY, hours: 10 }, rules)
      expect(day.hours).toBeCloseTo(10, 2)
      expect(day.amount).toBeCloseTo(275.9, 2)
      expect(day.check).toEqual([])
    }
  })

  it('is read as 08:00-17:00 up to its hours, and named when that pays a premium', () => {
    expect(priced({ work_date: SATURDAY, hours: 4 })).toEqual({ hours: 4, amount: 640, check: ['no_times'] })
    expect(priced({ work_date: SATURDAY, hours: 8 })).toEqual({ hours: 5, amount: 800, check: ['no_times'] })
  })

  it('is an ordinary office day on a weekday: no premium and nothing to ask', () => {
    expect(priced({ work_date: MONDAY, hours: 8 })).toEqual({ hours: 0, amount: 0, check: [] })
  })
})
