/**
 * The rules of the employee's page that are not a server's: how a day's
 * hours are counted from its times, how a week opens filled in, which sick
 * report the page asks about, and the calendar arithmetic under them.
 */
import { describe, expect, it } from 'vitest'
import { absenceCovering, absenceJustEnded, sickSince, type AbsenceReport } from '../absence'
import { addDays, daysBetween, daysOfMonth, firstOfMonth, isoWeekNumber, isWeekend, isWorkday, mondayOf, weekdayOf } from '../days'
import { claimMoneyWords, paidByCompanyCard } from '../receipts'
import { draftFromEarlier, draftHours, emptyDay, needsRest, reportOf, type WorkedReport } from '../worked'

describe('days', () => {
  it('adds days across a month, a year and a clock change', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    // The last Sunday of March, when the clocks go forward in Sweden.
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30')
  })

  it('knows the weekday, the weekend and the Monday of a week', () => {
    expect(weekdayOf('2026-12-14')).toBe(0) // a Monday
    expect(weekdayOf('2026-12-20')).toBe(6) // a Sunday
    expect(isWeekend('2026-12-19')).toBe(true)
    expect(isWeekend('2026-12-18')).toBe(false)
    expect(mondayOf('2026-12-17')).toBe('2026-12-14')
    expect(mondayOf('2026-12-14')).toBe('2026-12-14')
  })

  it('numbers weeks as the calendar on the wall does: the week of its Thursday', () => {
    expect(isoWeekNumber('2026-12-14')).toBe(51)
    // 2026 has 53 weeks; 1 January 2027 is a Friday in week 53 of 2026.
    expect(isoWeekNumber('2027-01-01')).toBe(53)
    expect(isoWeekNumber('2027-01-04')).toBe(1)
    // 29 December 2025 is a Monday in week 1 of 2026.
    expect(isoWeekNumber('2025-12-29')).toBe(1)
  })

  it('lists the days of a period and of a month', () => {
    expect(daysBetween('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'])
    expect(daysBetween('2026-12-02', '2026-12-01')).toEqual([])
    expect(daysOfMonth('2026-02-11')).toHaveLength(28)
    expect(daysOfMonth('2028-02-11')).toHaveLength(29)
    expect(firstOfMonth('2026-12-14', 1)).toBe('2027-01-01')
    expect(firstOfMonth('2026-01-31', -1)).toBe('2025-12-01')
  })
})

describe('a day of worked time', () => {
  it('counts the hours from when the person began and ended, less the break', () => {
    expect(draftHours({ start: '08:00', end: '17:00', rest: 60, hoursOnly: '' })).toBe(8)
    expect(draftHours({ start: '07:30', end: '16:00', rest: 30, hoursOnly: '' })).toBe(8)
    expect(draftHours({ start: '08:00', end: '12:15', rest: 0, hoursOnly: '' })).toBe(4.25)
  })

  it('takes an end before the start as the next day: a night shift', () => {
    expect(draftHours({ start: '22:00', end: '06:00', rest: 30, hoursOnly: '' })).toBe(7.5)
  })

  it('takes the same time twice as no shift, never as a whole day and night', () => {
    expect(draftHours({ start: '08:00', end: '08:00', rest: 30, hoursOnly: '' })).toBeNull()
  })

  it('does not count times until the break is said, and says so', () => {
    const day = { start: '08:00', end: '17:00', rest: null, hoursOnly: '' }
    expect(draftHours(day)).toBeNull()
    expect(needsRest(day)).toBe(true)
    expect(needsRest(emptyDay())).toBe(false)
  })

  it('takes hours given alone, with a comma or a point, and none that are no hours', () => {
    expect(draftHours({ ...emptyDay(), hoursOnly: '7,5' })).toBe(7.5)
    expect(draftHours({ ...emptyDay(), hoursOnly: '8' })).toBe(8)
    for (const none of ['', '  ', '0', '25', 'åtta']) expect(draftHours({ ...emptyDay(), hoursOnly: none })).toBeNull()
    // A break longer than the shift leaves nothing.
    expect(draftHours({ start: '08:00', end: '08:30', rest: 60, hoursOnly: '' })).toBeNull()
  })
})

const worked = (over: Partial<WorkedReport> & Pick<WorkedReport, 'work_date'>): WorkedReport => ({
  id: over.work_date,
  status: 'approved',
  decision_note: null,
  hours: 8,
  start_time: '08:00',
  end_time: '17:00',
  note: null,
  created_at: `${over.work_date}T17:00:00Z`,
  ...over,
})

describe('a week opened filled in', () => {
  it('fills a day in as the same weekday was last reported, with the break that makes the times come to its hours', () => {
    expect(draftFromEarlier([worked({ work_date: '2026-12-07' })], '2026-12-14')).toEqual({ start: '08:00', end: '17:00', rest: 60, hoursOnly: '' })
    // Reported with seconds, and half an hour's break.
    expect(
      draftFromEarlier([worked({ work_date: '2026-12-08', start_time: '07:00:00', end_time: '15:30:00', hours: 8 })], '2026-12-15'),
    ).toEqual({ start: '07:00', end: '15:30', rest: 30, hoursOnly: '' })
  })

  it('goes further back when last week has no such day, up to eight weeks, and takes hours alone when no times were given', () => {
    const reports = [worked({ work_date: '2026-11-30' }), worked({ work_date: '2026-11-17', start_time: null, end_time: null, hours: 7.5 })]
    expect(draftFromEarlier(reports, '2026-12-14').start).toBe('08:00')
    expect(draftFromEarlier(reports, '2026-12-15')).toEqual({ ...emptyDay(), hoursOnly: '7,5' })
    expect(draftFromEarlier([worked({ work_date: '2026-10-12' })], '2026-12-14')).toEqual(emptyDay())
  })

  it('goes by what stands: a withdrawn or rejected day is not a day that was reported', () => {
    const reports = [worked({ work_date: '2026-12-07', status: 'withdrawn' }), worked({ work_date: '2026-12-08', status: 'rejected' })]
    expect(draftFromEarlier(reports, '2026-12-14')).toEqual(emptyDay())
    expect(reportOf(reports, '2026-12-07')).toBeNull()
    expect(reportOf([worked({ work_date: '2026-12-07', status: 'pending' })], '2026-12-07')?.status).toBe('pending')
  })

  it('never fills in a break below none', () => {
    // Reported more hours than the times hold.
    expect(draftFromEarlier([worked({ work_date: '2026-12-07', hours: 10 })], '2026-12-14').rest).toBe(0)
  })
})

const away = (over: Partial<AbsenceReport> & Pick<AbsenceReport, 'date_from' | 'date_to'>): AbsenceReport => ({
  id: `${over.date_from}:${over.absence_type ?? 'sick'}`,
  status: 'pending',
  decision_note: null,
  absence_type: 'sick',
  hours_per_day: null,
  note: null,
  created_at: `${over.date_from}T07:00:00Z`,
  ...over,
})

describe('sick or vab, and the question the day after', () => {
  const monday = away({ date_from: '2026-12-14', date_to: '2026-12-14' })

  it('finds the report that covers today, when one stands', () => {
    expect(absenceCovering([monday], '2026-12-14')?.id).toBe(monday.id)
    expect(absenceCovering([monday], '2026-12-15')).toBeNull()
    expect(absenceCovering([{ ...monday, status: 'withdrawn' }], '2026-12-14')).toBeNull()
    expect(absenceCovering([{ ...monday, status: 'rejected' }], '2026-12-14')).toBeNull()
    // Vacation is no sick report.
    expect(absenceCovering([away({ date_from: '2026-12-14', date_to: '2026-12-18', absence_type: 'vacation' })], '2026-12-15')).toBeNull()
  })

  it('asks about a report that ended yesterday, or before a weekend, and not one long past', () => {
    expect(absenceJustEnded([monday], '2026-12-15')?.id).toBe(monday.id)
    // Sick on Friday, opened on Monday; sick on Thursday, opened on Monday.
    const friday = away({ date_from: '2026-12-11', date_to: '2026-12-11' })
    expect(absenceJustEnded([friday], '2026-12-14')?.id).toBe(friday.id)
    const thursday = away({ date_from: '2026-12-10', date_to: '2026-12-10' })
    expect(absenceJustEnded([thursday], '2026-12-14')?.id).toBe(thursday.id)
    // Three working days may have passed since (Friday, Monday, Tuesday), a fourth not.
    expect(absenceJustEnded([thursday], '2026-12-16')?.id).toBe(thursday.id)
    expect(absenceJustEnded([thursday], '2026-12-17')).toBeNull()
  })

  it('counts no day that nobody works: the question survives Christmas, New Year and Easter', () => {
    expect(isWorkday('2026-12-23')).toBe(true)
    // Julafton, a Saturday and nyårsafton are days nobody ordinarily works.
    expect(['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-31', '2027-01-01'].some(isWorkday)).toBe(false)
    // Sick on the Wednesday before Christmas: asked on the Monday after, the first working day.
    const beforeChristmas = away({ date_from: '2026-12-23', date_to: '2026-12-23' })
    expect(absenceJustEnded([beforeChristmas], '2026-12-28')?.id).toBe(beforeChristmas.id)
    // Sick on the Wednesday before New Year: asked on Monday 4 January.
    const beforeNewYear = away({ date_from: '2026-12-30', date_to: '2026-12-30' })
    expect(absenceJustEnded([beforeNewYear], '2027-01-04')?.id).toBe(beforeNewYear.id)
    // Sick on Maundy Thursday 2027: asked on the Tuesday after Easter.
    const maundyThursday = away({ date_from: '2027-03-25', date_to: '2027-03-25' })
    expect(absenceJustEnded([maundyThursday], '2027-03-30')?.id).toBe(maundyThursday.id)
    // Never further back than two weeks, whatever the calendar holds.
    expect(absenceJustEnded([beforeChristmas], '2027-01-07')).toBeNull()
  })

  it('asks nothing when the days since are accounted for: another absence, or worked time reported', () => {
    // On vacation today, after a sick Friday.
    const friday = away({ date_from: '2026-12-11', date_to: '2026-12-11' })
    const vacation = away({ date_from: '2026-12-14', date_to: '2026-12-18', absence_type: 'vacation' })
    expect(absenceJustEnded([friday, vacation], '2026-12-14')).toBeNull()
    // Sick on Wednesday, worked on Thursday, asked on Friday: the person has been back.
    const wednesday = away({ date_from: '2026-12-16', date_to: '2026-12-16' })
    expect(absenceJustEnded([wednesday], '2026-12-18', ['2026-12-17'])).toBeNull()
    // Worked time on a day before the report ended says nothing about being back.
    expect(absenceJustEnded([wednesday], '2026-12-17', ['2026-12-15'])?.id).toBe(wednesday.id)
  })

  it('asks nothing while a report covers today, and asks about the latest when several ended', () => {
    const tuesday = away({ date_from: '2026-12-15', date_to: '2026-12-15' })
    expect(absenceJustEnded([monday, tuesday], '2026-12-15')).toBeNull()
    expect(absenceJustEnded([monday, tuesday], '2026-12-16')?.id).toBe(tuesday.id)
  })

  it('counts a sick period from its first day, across reports that follow each other and a weekend between', () => {
    const reports = [
      away({ date_from: '2026-12-10', date_to: '2026-12-11' }),
      away({ date_from: '2026-12-14', date_to: '2026-12-14' }),
      away({ date_from: '2026-12-15', date_to: '2026-12-17' }),
    ]
    expect(sickSince(reports, '2026-12-17')).toBe('2026-12-10')
    // A week between is another period.
    expect(sickSince([away({ date_from: '2026-12-01', date_to: '2026-12-02' }), monday], '2026-12-14')).toBe('2026-12-14')
    // Vab is no sick period, and a day nobody is sick has none.
    expect(sickSince([away({ date_from: '2026-12-14', date_to: '2026-12-14', absence_type: 'vab' })], '2026-12-14')).toBeNull()
    expect(sickSince(reports, '2026-12-18')).toBeNull()
  })
})

describe('what the page says of an approved expense\'s money', () => {
  const t = (key: string, values?: Record<string, string>) => (values ? `${key}:${values.day}` : key)
  const dayOf = (iso: string) => `day(${iso})`
  const claim = { amount_sek: 349, expense_date: '2026-12-07', paid: false }

  it('says the day it was paid, how and when it is planned, or that it waits', () => {
    const today = '2026-12-14'
    expect(claimMoneyWords({ ...claim, paid: true, paid_date: '2026-12-10' }, t, dayOf, today)).toBe('status_paid_on:day(2026-12-10)')
    expect(claimMoneyWords({ ...claim, paid: true, paid_date: today }, t, dayOf, today)).toBe('status_paid_on:day(2026-12-14)')
    expect(claimMoneyWords({ ...claim, paid: true, paid_date: null }, t, dayOf, today)).toBe('status_paid')
    // Marked paid when the salary run was booked, for a payment day still ahead: it is not paid yet.
    expect(claimMoneyWords({ ...claim, paid: true, paid_date: '2026-12-23' }, t, dayOf, today)).toBe('status_planned_day:day(2026-12-23)')
    expect(claimMoneyWords({ ...claim, planned: { with: 'salary', date: '2026-12-23' } }, t, dayOf, today)).toBe('status_planned_salary:day(2026-12-23)')
    expect(claimMoneyWords({ ...claim, planned: { with: 'bank', date: '2026-12-16' } }, t, dayOf, today)).toBe('status_planned_bank:day(2026-12-16)')
    expect(claimMoneyWords({ ...claim, planned: null }, t, dayOf, today)).toBe('status_approved_unpaid')
    // An older answer without the new fields reads as before.
    expect(claimMoneyWords(claim, t, dayOf, today)).toBe('status_approved_unpaid')
  })
})

describe('a receipt the company card paid', () => {
  it('is told apart from a plain rejection, which may be sent again', () => {
    expect(paidByCompanyCard({ status: 'rejected', decision_reason: 'company_card' })).toBe(true)
    expect(paidByCompanyCard({ status: 'rejected', decision_reason: null })).toBe(false)
    expect(paidByCompanyCard({ status: 'rejected' })).toBe(false)
    expect(paidByCompanyCard({ status: 'pending', decision_reason: null })).toBe(false)
  })
})
