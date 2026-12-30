/**
 * The rules of the employee's page that are not a server's: how a day's
 * hours are counted from its times, how a week opens filled in, which sick
 * report the page asks about, and the calendar arithmetic under them.
 */
import { describe, expect, it } from 'vitest'
import { absenceCovering, absenceJustEnded, sickSince, type AbsenceReport } from '../absence'
import { addDays, daysBetween, daysOfMonth, firstOfMonth, isoWeekNumber, isWeekend, isWorkday, mondayOf, weekdayOf } from '../days'
import { claimMoneyWords, paidByCompanyCard } from '../receipts'
import { computePremiums, type PremiumRule } from '@/lib/salary/shift-premium-engine'
import { breaksBetween, draftFromEarlier, emptyDay, readDay, reportOf, withBreak, type DayDraft, type WorkedReport } from '../worked'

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

/** A day filled in with its times and breaks: '60' is an hour without a time, '30@18:30' half an hour from 18:30. */
const times = (start: string, end: string, breaks: string | null): DayDraft => ({
  start,
  end,
  breaks:
    breaks === null
      ? null
      : breaks.split(' ').filter(Boolean).map((text) => ({ minutes: Number(text.split('@')[0]), from: text.split('@')[1] ?? null })),
  hoursOnly: '',
})

/** OB in kronor per hour, from one time to another on the weekdays (1 is Monday). */
const ob = (start_time: string, end_time: string, over: Partial<PremiumRule> = {}): PremiumRule => ({
  id: `${start_time}-${end_time}`,
  name: 'OB',
  item_type: 'ob_weekday_evening',
  day_of_week: [1, 2, 3, 4, 5],
  start_time,
  end_time,
  amount_form: 'sek_per_hour',
  sek_per_hour: 50,
  premium_percent: null,
  monthly_divisor: null,
  hourly_divisor: null,
  valid_from: null,
  valid_to: null,
  priority: 0,
  is_active: true,
  applies_to_all_employees: true,
  applies_to_employee_ids: [],
  ...over,
})
/** A shop's evenings: OB from 18:15 until midnight. */
const EVENINGS = [ob('18:15', '00:00')]

// A Monday.
const DAY = '2026-12-14'
const hoursOf = (draft: DayDraft, rules: PremiumRule[] = [], day = DAY) => readDay(day, draft, rules).hours
const left = (draft: DayDraft, rules: PremiumRule[] = [], day = DAY) => readDay(day, draft, rules).left

describe('a day of worked time', () => {
  it('counts the hours from when the person began and ended, less the break', () => {
    expect(hoursOf(times('08:00', '17:00', '60'))).toBe(8)
    expect(hoursOf(times('07:30', '16:00', '30'))).toBe(8)
    expect(hoursOf(times('08:00', '12:15', ''))).toBe(4.25)
    // A third of an hour is counted in minutes, and rounded once.
    expect(hoursOf(times('08:00', '15:20', '10'))).toBe(7.17)
  })

  it('takes an end before the start as the next day: a night shift', () => {
    expect(hoursOf(times('22:00', '06:00', '30'))).toBe(7.5)
  })

  it('counts the hours that passed on the nights the clocks change, as the salary run does', () => {
    expect(hoursOf(times('22:00', '06:00', '30'), [], '2026-10-24')).toBe(8.5)
    expect(hoursOf(times('22:00', '06:00', '30@02:00'), [], '2026-10-24')).toBe(8.5)
    // Breaks in a row through the hour that comes twice: together longer than the clock shows.
    for (const [rests, hours] of [['60@01:30 30@02:30', 7.5], ['60@01:00 60@02:00', 7], ['30@02:00 30@02:30', 8], ['120@01:30', 7]] as const) {
      expect(hoursOf(times('22:00', '06:00', rests), [], '2026-10-24'), rests).toBe(hours)
    }
    // No day is reported with more than 24 hours, and that night has room for them.
    expect(readDay('2026-10-25', times('00:00', '23:30', ''), [])).toEqual({ left: 'day', hours: null, shifts: [] })
    expect(hoursOf(times('00:00', '23:30', '30'), [], '2026-10-25')).toBe(24)
    expect(hoursOf(times('22:00', '06:00', ''), [], '2027-03-27')).toBe(7)
    // A break is as long as it was, also when the clock skips an hour in the middle of it.
    for (const rest of ['60', '60@01:30', '60@02:00', '60@01:00', '60@04:00']) {
      expect(hoursOf(times('22:00', '06:00', rest), [], '2027-03-27'), rest).toBe(6)
    }
    expect(readDay('2027-03-27', times('22:00', '06:00', '60@01:30'), EVENINGS).shifts).toEqual([
      { start_time: '22:00', end_time: '01:30' },
      { start_time: '03:30', end_time: '06:00' },
    ])
  })

  it('does not count times until the break is said, and says so', () => {
    expect(readDay(DAY, times('08:00', '17:00', null), [])).toEqual({ left: 'rest', hours: null, shifts: [] })
    // A day off has nothing left to say.
    expect(readDay(DAY, emptyDay(), [])).toEqual({ left: null, hours: null, shifts: [] })
  })

  it('takes hours given alone, with a comma or a point', () => {
    expect(hoursOf({ ...emptyDay(), hoursOnly: '7,5' })).toBe(7.5)
    expect(readDay(DAY, { ...emptyDay(), hoursOnly: '8' }, EVENINGS)).toEqual({ left: null, hours: 8, shifts: [] })
    for (const none of ['', '  ', '0']) expect(readDay(DAY, { ...emptyDay(), hoursOnly: none }, []), none).toMatchObject({ left: null, hours: null })
  })

  it('is not whole while it is half filled in: the week waits for it, and it is not taken for a day off', () => {
    for (const draft of [
      times('08:00', '', null),
      times('', '17:00', '60'),
      // The same time twice is no shift, and never a whole day and night.
      times('08:00', '08:00', '30'),
      // A break as long as the day.
      times('08:00', '08:30', '60'),
      times('08:00', '08:30', '30'),
      { ...emptyDay(), hoursOnly: '25' },
      { ...emptyDay(), hoursOnly: 'åtta' },
    ]) {
      expect(readDay(DAY, draft, []), JSON.stringify(draft)).toEqual({ left: 'day', hours: null, shifts: [] })
    }
  })
})

describe('when the break was', () => {
  it('is asked on a day whose pay depends on it, and no hours are counted before it is said', () => {
    expect(readDay(DAY, times('12:00', '21:00', '60'), EVENINGS)).toEqual({ left: 'rest_from', hours: null, shifts: [] })
    expect(readDay(DAY, times('12:00', '21:00', '60@16:00'), EVENINGS)).toMatchObject({ left: null, hours: 8 })
    // No break, no question.
    expect(left(times('12:00', '21:00', ''), EVENINGS)).toBeNull()
  })

  it('is not asked where it changes nothing', () => {
    const noQuestion: [string, DayDraft, PremiumRule[]][] = [
      ['no rules', times('12:00', '21:00', '60'), []],
      ['home before the evening', times('08:00', '17:00', '60'), EVENINGS],
      ['a Sunday rule on a Monday', times('12:00', '21:00', '60'), [ob('00:00', '00:00', { day_of_week: [7] })]],
      ['a rule that starts in April', times('12:00', '21:00', '60'), [ob('18:15', '00:00', { valid_from: '2027-04-01' })]],
      ['every hour of the day pays the same', times('12:00', '21:00', '60'), [ob('00:00', '00:00')]],
    ]
    for (const [why, draft, rules] of noQuestion) expect(readDay(DAY, draft, rules), why).toMatchObject({ left: null, hours: 8 })
    // A rule that ended on the 20th still pays the 14th, whatever the date is today.
    expect(left(times('12:00', '21:00', '60'), [ob('18:15', '00:00', { valid_to: '2026-12-20' })])).toBe('rest_from')
  })

  it('has to be inside the day: after its start, and over before its end', () => {
    for (const from of ['12:00', '20:00', '20:30', '21:00', '08:00']) expect(left(times('12:00', '21:00', `60@${from}`), EVENINGS), from).toBe('rest_outside')
    // A night: 02:00 is inside it, 21:00 is not.
    expect(left(times('22:00', '06:00', '30@02:00'))).toBeNull()
    expect(left(times('22:00', '06:00', '30@23:45'))).toBeNull()
    expect(left(times('22:00', '06:00', '30@21:00'))).toBe('rest_outside')
  })

  it('makes two shifts of the day, over midnight too', () => {
    const shiftsOf = (draft: DayDraft) => readDay(DAY, draft, EVENINGS).shifts.map((shift) => `${shift.start_time}-${shift.end_time}`)
    expect(shiftsOf(times('12:00', '21:00', '60@16:00'))).toEqual(['12:00-16:00', '17:00-21:00'])
    expect(shiftsOf(times('22:00', '06:00', '30@23:45'))).toEqual(['22:00-23:45', '00:15-06:00'])
    // One shift when there was no break, or when nobody had to say when it was.
    expect(shiftsOf(times('12:00', '21:00', ''))).toEqual(['12:00-21:00'])
    expect(shiftsOf(times('08:00', '17:00', '60'))).toEqual(['08:00-17:00'])
  })

  it('takes a second break, so that each hour gets the premium it was worked at', () => {
    const day = times('12:00', '21:00', '30@18:30 30@14:00')
    const read = readDay(DAY, day, EVENINGS)
    expect(read).toEqual({
      left: null,
      hours: 8,
      shifts: [
        { start_time: '12:00', end_time: '14:00' },
        { start_time: '14:30', end_time: '18:30' },
        { start_time: '19:00', end_time: '21:00' },
      ],
    })
    // 18:15 to 21:00 less the half hour in it.
    const { lines, daysToCheck } = computePremiums({ employeeId: '', baseHourlyRate: 0, workedDays: [{ work_date: DAY, hours: 8, shifts: read.shifts }], rules: EVENINGS })
    expect(lines.map((line) => line.hours)).toEqual([2.25])
    expect(daysToCheck).toEqual([])
    // The second one is asked for too, and two cannot be in each other.
    expect(left(times('12:00', '21:00', '30@14:00 30'), EVENINGS)).toBe('rest_from')
    expect(left(times('12:00', '21:00', '60@14:00 30@14:30'), EVENINGS)).toBe('rest_outside')
    // One right after the other is a longer one.
    expect(readDay(DAY, times('12:00', '21:00', '30@19:00 30@19:30'), EVENINGS).shifts).toEqual([
      { start_time: '12:00', end_time: '19:00' },
      { start_time: '20:00', end_time: '21:00' },
    ])
  })

  it('counts as not said while its time is typed again', () => {
    const cleared: DayDraft = { ...times('12:00', '21:00', null), breaks: [{ minutes: 60, from: '' }] }
    expect(left(cleared, EVENINGS)).toBe('rest_from')
    expect(readDay(DAY, cleared, [])).toMatchObject({ left: null, hours: 8, shifts: [{ start_time: '12:00', end_time: '21:00' }] })
  })

  it('is added, made longer and taken away one at a time', () => {
    const [first, second] = [{ minutes: 30, from: '14:00' }, { minutes: 45, from: '18:30' }]
    expect(withBreak(null, 0, 60)).toEqual([{ minutes: 60, from: null }])
    expect(withBreak(null, 0, 0)).toEqual([])
    expect(withBreak([first, second], 0, 60)).toEqual([{ minutes: 60, from: '14:00' }, second])
    expect(withBreak([first, second], 1, 0)).toEqual([first])
  })

  it('is read back from the shifts, one between each two', () => {
    const shifts = [{ start_time: '12:00', end_time: '14:00' }, { start_time: '14:30', end_time: '18:30' }, { start_time: '19:00', end_time: '21:00' }]
    expect(breaksBetween(shifts)).toEqual([{ start: '14:00', end: '14:30' }, { start: '18:30', end: '19:00' }])
    expect(breaksBetween([])).toEqual([])
  })
})

const worked = (over: Partial<WorkedReport> & Pick<WorkedReport, 'work_date'>): WorkedReport => ({
  id: over.work_date,
  status: 'approved',
  decision_note: null,
  hours: 8,
  start_time: '08:00',
  end_time: '17:00',
  shifts: [{ start_time: '08:00', end_time: '17:00' }],
  note: null,
  created_at: `${over.work_date}T17:00:00Z`,
  ...over,
})

describe('a week opened filled in', () => {
  it('fills a day in as the same weekday was last reported, with the break that makes the times come to its hours', () => {
    expect(draftFromEarlier([worked({ work_date: '2026-12-07' })], '2026-12-14')).toEqual(times('08:00', '17:00', '60'))
    const early = worked({ work_date: '2026-12-08', shifts: [{ start_time: '07:00:00', end_time: '15:30:00' }], hours: 8 })
    expect(draftFromEarlier([early], '2026-12-15')).toEqual(times('07:00', '15:30', '30'))
    // Hours in hundredths: a break of twenty minutes, not of twenty and a half.
    expect(draftFromEarlier([worked({ work_date: '2026-12-07', hours: 8.67 })], '2026-12-14')).toEqual(times('08:00', '17:00', '20'))
  })

  it('remembers when the breaks were, when the report says it', () => {
    const shifts = [{ start_time: '08:00', end_time: '12:30' }, { start_time: '13:30', end_time: '17:00' }]
    expect(draftFromEarlier([worked({ work_date: '2026-12-07', shifts })], '2026-12-14')).toEqual(times('08:00', '17:00', '60@12:30'))
    // Two of them, and hours that leave out half an hour more.
    const three = [{ start_time: '12:00', end_time: '14:00' }, { start_time: '14:30', end_time: '18:30' }, { start_time: '19:00', end_time: '21:00' }]
    expect(draftFromEarlier([worked({ work_date: '2026-12-07', shifts: three })], '2026-12-14')).toEqual(times('12:00', '21:00', '30@14:00 30@18:30'))
    expect(draftFromEarlier([worked({ work_date: '2026-12-07', shifts: three, hours: 7.5 })], '2026-12-14')).toEqual(times('12:00', '21:00', '30@14:00 30@18:30 30'))
  })

  it('takes the night the clocks changed for what it was: no break of an hour that nobody took', () => {
    const night = worked({ work_date: '2026-10-24', shifts: [{ start_time: '22:00', end_time: '06:00' }], hours: 8.5 })
    expect(draftFromEarlier([night], '2026-10-31')).toEqual(times('22:00', '06:00', '30'))
    const skipped = [{ start_time: '22:00', end_time: '01:30' }, { start_time: '03:30', end_time: '06:00' }]
    expect(draftFromEarlier([worked({ work_date: '2027-03-27', shifts: skipped, hours: 6 })], '2027-04-03')).toEqual(times('22:00', '06:00', '60@01:30'))
  })

  it('goes further back when last week has no such day, up to eight weeks, and takes hours alone when no times were given', () => {
    const reports = [worked({ work_date: '2026-11-30' }), worked({ work_date: '2026-11-17', start_time: null, end_time: null, shifts: [], hours: 7.5 })]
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
    expect(draftFromEarlier([worked({ work_date: '2026-12-07', hours: 10 })], '2026-12-14').breaks).toEqual([])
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
