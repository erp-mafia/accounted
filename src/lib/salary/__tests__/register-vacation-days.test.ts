/**
 * How many semesterdagar the vacation rows of the payroll calendar are.
 * Semesterlagen (1977:480) 3 a, 9, 12 a and 15 §§, riksdagen.se.
 *
 * 2026: Monday 6 July and the two weeks after it have no holiday. Thursday
 * 14 May is Kristi himmelsfärdsdag, Friday 19 June midsommarafton, and the
 * week of Monday 21 December holds julafton (Thursday) and juldagen (Friday).
 */
import { describe, expect, it } from 'vitest'
import { addDaysIso } from '@/lib/dates/iso'
import type { AbsenceDay } from '../derive-absence-line-items'
import {
  registerVacationDays,
  undeterminedVacationWeeks,
  vacationWeekDates,
  type RegisterVacationInput,
  type VacationWeekRow,
} from '../register-vacation-days'

const day = (absence_date: string, absence_type: AbsenceDay['absence_type'] = 'vacation', hours = 8): AbsenceDay => ({
  absence_date,
  absence_type,
  hours,
})

/** Monday to Friday from `monday`, as an approved range is written: holidays too. */
const week = (monday: string, hours = 8): AbsenceDay[] =>
  [0, 1, 2, 3, 4].map((n) => day(addDaysIso(monday, n), 'vacation', hours))

function count(periodDays: AbsenceDay[], over: Partial<RegisterVacationInput> = {}) {
  return registerVacationDays({ periodDays, lateDays: [], workdaysPerWeek: 5, ...over })
}

function daysOff(periodDays: AbsenceDay[], over: Partial<RegisterVacationInput> = {}): number {
  const result = count(periodDays, over)
  if (!result.ok) throw new Error(result.reason.sv)
  return result.daysOff
}

describe('registerVacationDays: which days count (3 a §)', () => {
  it('a week off is five days', () => {
    expect(count(week('2026-07-06'))).toEqual({
      ok: true,
      daysOff: 5,
      dates: ['2026-07-06', '2026-07-07', '2026-07-08', '2026-07-09', '2026-07-10'],
      lateDates: [],
      weekendDates: [],
      outsideEmployment: [],
      partWeekDates: [],
      lateOverVacation: [],
    })
  })

  it('only vacation rows count', () => {
    expect(daysOff([day('2026-07-06', 'vab'), day('2026-07-07', 'sick')])).toBe(0)
    expect(daysOff([day('2026-07-06', 'vab'), day('2026-07-07')])).toBe(1)
  })

  it('public holidays and Midsummer, Christmas and New Year\'s Eve are no vacation days', () => {
    // Kristi himmelsfärdsdag, midsommarafton, julafton + juldagen.
    expect(daysOff(week('2026-05-11'))).toBe(4)
    expect(daysOff(week('2026-06-15'))).toBe(4)
    expect(daysOff(week('2026-12-21'))).toBe(3)
    // Nyårsafton and nyårsdagen.
    expect(daysOff(week('2026-12-28'))).toBe(3)
  })

  it('a Saturday or Sunday counts no day, and is told', () => {
    const result = count([...week('2026-07-06'), day('2026-07-11'), day('2026-07-12')])
    expect(result).toMatchObject({ ok: true, daysOff: 5, weekendDates: ['2026-07-11', '2026-07-12'] })
  })

  it('a row is one whole day whatever hours it holds, so a schedule changed after the approval changes nothing', () => {
    for (const hours of [0, 4, 6.4, 8, 24]) expect(daysOff([day('2026-07-06', 'vacation', hours)])).toBe(1)
  })

  it('days before the first and after the last day of employment count as none, and are told', () => {
    const result = count([...week('2026-07-06'), ...week('2026-07-13')], {
      employmentStart: '2026-07-07',
      employmentEnd: '2026-07-14',
    })
    expect(result).toMatchObject({
      ok: true,
      daysOff: 6,
      dates: ['2026-07-07', '2026-07-08', '2026-07-09', '2026-07-10', '2026-07-13', '2026-07-14'],
      outsideEmployment: ['2026-07-06', '2026-07-15', '2026-07-16', '2026-07-17'],
    })
  })
})

describe('registerVacationDays: fewer than five days a week (12 a §)', () => {
  it('a whole week off at four days a week is four days, not five', () => {
    expect(daysOff(week('2026-07-06'), { workdaysPerWeek: 4 })).toBe(4)
  })

  it('three whole weeks at four days a week are twelve days, 15 paid days at 1.25', () => {
    const threeWeeks = [...week('2026-07-06'), ...week('2026-07-13'), ...week('2026-07-20')]
    expect(daysOff(threeWeeks, { workdaysPerWeek: 4 })).toBe(12)
  })

  it('a whole week at 2.5, 3.5 or 4.5 days a week is that many days', () => {
    for (const workdaysPerWeek of [2.5, 3.5, 4.5]) {
      expect(daysOff(week('2026-07-06'), { workdaysPerWeek })).toBe(workdaysPerWeek)
    }
  })

  it('the three days worked in one of the weeks of 2.5 days a week are three days', () => {
    expect(daysOff(week('2026-07-06').slice(0, 3), { workdaysPerWeek: 2.5 })).toBe(3)
    expect(daysOff(week('2026-07-06').slice(0, 4), { workdaysPerWeek: 3.5 })).toBe(4)
  })

  it('a part of a week counts the days reported, and names them for a check', () => {
    const result = count([...week('2026-07-06'), day('2026-07-13'), day('2026-07-14')], { workdaysPerWeek: 4 })
    expect(result).toMatchObject({ ok: true, daysOff: 6, partWeekDates: ['2026-07-13', '2026-07-14'] })
    // A full-timer's part of a week is plain.
    expect(count([day('2026-07-13')])).toMatchObject({ partWeekDates: [] })
  })

  it('six days a week counts as it is: the weekend around the leave is free time, not vacation days', () => {
    expect(daysOff(week('2026-07-06'), { workdaysPerWeek: 6 })).toBe(5)
  })

  it('a week two runs share is one work week, whichever run counts', () => {
    // Monday 30 November belongs to November's window, the rest to December's.
    const [monday, ...rest] = week('2026-11-30')
    const all: VacationWeekRow[] = week('2026-11-30')
    const november = daysOff([monday], { workdaysPerWeek: 4, weekRows: all })
    const december = daysOff(rest, { workdaysPerWeek: 4, weekRows: all })
    expect([november, december]).toEqual([1, 3])
  })

  it('a late day of a week whose work week is already counted adds nothing', () => {
    const [monday, ...rest] = week('2026-11-30')
    const weekRows: VacationWeekRow[] = [{ ...monday, carried_to_run_id: 'run-january' }, ...rest]
    // December counted Tuesday to Friday: four days, its own rows first.
    expect(daysOff(rest, { workdaysPerWeek: 4, weekRows })).toBe(4)
    expect(daysOff([monday], { lateDays: [monday], workdaysPerWeek: 4, weekRows })).toBe(0)
  })

  it('late days of one week carried to two runs count in the order they came in, and never twice', () => {
    const [monday, tuesday, wednesday, thursday, friday] = week('2026-11-30')
    // Three days in December's own run, Monday carried to January, Tuesday to February.
    const weekRows: VacationWeekRow[] = [
      { ...tuesday, carried_to_run_id: 'run-february', created_at: '2027-02-02T08:00:00Z' },
      { ...monday, carried_to_run_id: 'run-january', created_at: '2027-01-04T08:00:00Z' },
      wednesday,
      thursday,
      friday,
    ]
    const inJanuary = weekRows.slice(1)
    expect(daysOff([wednesday, thursday, friday], { workdaysPerWeek: 4, weekRows: [wednesday, thursday, friday] })).toBe(3)
    expect(daysOff([monday], { lateDays: [monday], workdaysPerWeek: 4, weekRows: inJanuary })).toBe(1)
    expect(daysOff([tuesday], { lateDays: [tuesday], workdaysPerWeek: 4, weekRows })).toBe(0)
  })

  it('refuses a holiday week with more weekdays than the work week, and names it', () => {
    const result = count(week('2026-05-11'), { workdaysPerWeek: 4 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason.sv).toContain('veckan från 2026-05-11')
    expect(result.reason.en).toContain('week from 2026-05-11')
    // Reported without the day they are free anyway, it is settled.
    expect(daysOff(week('2026-05-11').slice(0, 4), { workdaysPerWeek: 4 })).toBe(3)
  })
})

describe('undeterminedVacationWeeks', () => {
  const dates = (monday: string) => week(monday).map((d) => d.absence_date)

  it('is empty for a five-day week, a week without a holiday, and the days of the work week', () => {
    expect(undeterminedVacationWeeks(dates('2026-05-11'), 5)).toEqual([])
    expect(undeterminedVacationWeeks(dates('2026-05-11'), null)).toEqual([])
    expect(undeterminedVacationWeeks(dates('2026-07-06'), 4)).toEqual([])
    expect(undeterminedVacationWeeks(dates('2026-05-11').slice(0, 4), 4)).toEqual([])
  })

  it('a whole holiday week at 4.5 days a week cannot be told either', () => {
    expect(undeterminedVacationWeeks(dates('2026-05-11'), 4.5)).toEqual(['2026-05-11'])
  })

  it('names the Monday of each week that cannot be told', () => {
    expect(undeterminedVacationWeeks([...dates('2026-05-04'), ...dates('2026-05-11')], 4)).toEqual(['2026-05-11'])
  })
})

describe('registerVacationDays: sick during vacation (15 §)', () => {
  it('refuses a date with both vacation and sick leave, and names it', () => {
    const result = count([...week('2026-07-06'), day('2026-07-08', 'sick')])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason.sv).toContain('2026-07-08')
    expect(result.reason.sv).toContain('Semesterlagen 15 §')
  })

  it('refuses part of a day of other absence too: the vacation is the whole day', () => {
    expect(count([day('2026-07-06'), day('2026-07-06', 'vab', 2)]).ok).toBe(false)
  })

  it('a sick Saturday in the vacation is no conflict: the day is no vacation day', () => {
    expect(daysOff([...week('2026-07-06'), day('2026-07-11'), day('2026-07-11', 'sick')])).toBe(5)
  })

  it('names late sick leave on a day an earlier run counted as vacation', () => {
    const late = day('2026-06-10', 'sick')
    const weekRows: VacationWeekRow[] = [day('2026-06-10'), { ...late, carried_to_run_id: 'run-july' }]
    expect(count([late], { lateDays: [late], weekRows })).toMatchObject({
      ok: true,
      daysOff: 0,
      lateOverVacation: ['2026-06-10'],
    })
    expect(count([late], { lateDays: [late], weekRows: weekRows.slice(1) })).toMatchObject({ lateOverVacation: [] })
  })

  it('sees the sick day an earlier run already paid, next to a late vacation day', () => {
    const late = day('2026-06-10')
    const weekRows: VacationWeekRow[] = [{ ...late, carried_to_run_id: 'run-july' }, day('2026-06-10', 'sick')]
    expect(count([late], { lateDays: [late], weekRows }).ok).toBe(false)
  })
})

describe('vacationWeekDates: which other rows counting needs', () => {
  const vacation = [day('2026-07-07')]
  const monToFri = week('2026-07-06').map((d) => d.absence_date)

  it('none for vacation at five days a week, the whole week on a shorter one', () => {
    expect(vacationWeekDates({ periodDays: vacation, lateDays: [] }, 5)).toEqual([])
    expect(vacationWeekDates({ periodDays: vacation, lateDays: [] }, 4)).toEqual(monToFri)
    expect(vacationWeekDates({ periodDays: [day('2026-07-07', 'vab')], lateDays: [] }, 4)).toEqual([])
  })

  it('the dates of late days of every type', () => {
    const late = [day('2026-06-10', 'sick'), day('2026-06-11')]
    expect(vacationWeekDates({ periodDays: late, lateDays: late }, 5)).toEqual(['2026-06-10', '2026-06-11'])
  })
})
