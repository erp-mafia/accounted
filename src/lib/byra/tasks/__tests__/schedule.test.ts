import { describe, expect, it } from 'vitest'
import { dueDatesBetween, fallsDueOn, quarterlyMonths, sameSchedule, scheduleFor, type TaskRuleDays } from '../schedule'

const weekly = (weekday: number, extra: Partial<TaskRuleDays> = {}): TaskRuleDays => ({
  cadence: 'weekly',
  weekday,
  month_day: null,
  month: null,
  starts_on: '2026-01-01',
  ended_on: null,
  ...extra,
})
const monthly = (monthDay: number, extra: Partial<TaskRuleDays> = {}): TaskRuleDays => ({
  cadence: 'monthly',
  weekday: null,
  month_day: monthDay,
  month: null,
  starts_on: '2026-01-01',
  ended_on: null,
  ...extra,
})
const quarterly = (month: number, monthDay: number, extra: Partial<TaskRuleDays> = {}): TaskRuleDays =>
  monthly(monthDay, { cadence: 'quarterly', month, ...extra })
const yearly = (month: number, monthDay: number, extra: Partial<TaskRuleDays> = {}): TaskRuleDays =>
  monthly(monthDay, { cadence: 'yearly', month, ...extra })

describe('dueDatesBetween', () => {
  it('a weekly task falls due on its weekday every week', () => {
    // Week 48 of 2026: Monday 23 November to Sunday 29 November; Thursday is the 26th.
    expect(dueDatesBetween(weekly(4), '2026-11-23', '2026-11-29')).toEqual(['2026-11-26'])
    expect(dueDatesBetween(weekly(1), '2026-11-23', '2026-12-13')).toEqual(['2026-11-23', '2026-11-30', '2026-12-07'])
    expect(dueDatesBetween(weekly(7), '2026-11-23', '2026-11-29')).toEqual(['2026-11-29'])
  })

  it('a monthly task falls due on its day, and on the last day of a shorter month', () => {
    expect(dueDatesBetween(monthly(15), '2026-11-01', '2027-01-31')).toEqual(['2026-11-15', '2026-12-15', '2027-01-15'])
    expect(dueDatesBetween(monthly(31), '2026-01-01', '2026-04-30')).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'])
    expect(dueDatesBetween(monthly(30), '2028-02-01', '2028-02-29')).toEqual(['2028-02-29'])
  })

  it('a quarterly task falls due in its month and every third month after it', () => {
    expect(dueDatesBetween(quarterly(2, 12), '2026-01-01', '2027-03-31')).toEqual([
      '2026-02-12',
      '2026-05-12',
      '2026-08-12',
      '2026-11-12',
      '2027-02-12',
    ])
    // The last day of each month it falls in.
    expect(dueDatesBetween(quarterly(3, 31), '2026-01-01', '2026-12-31')).toEqual(['2026-03-31', '2026-06-30', '2026-09-30', '2026-12-31'])
    expect(dueDatesBetween(quarterly(1, 15), '2026-02-01', '2026-03-31')).toEqual([])
  })

  it('a yearly task falls due once a year, in its month', () => {
    expect(dueDatesBetween(yearly(6, 30), '2026-01-01', '2028-12-31')).toEqual(['2026-06-30', '2027-06-30', '2028-06-30'])
    // 29 February, and the 28th in a year without one.
    expect(dueDatesBetween(yearly(2, 29), '2027-01-01', '2028-12-31')).toEqual(['2027-02-28', '2028-02-29'])
    // Set up after its day: next year is the first.
    expect(dueDatesBetween(yearly(3, 31, { starts_on: '2026-12-17' }), '2026-01-01', '2027-12-31')).toEqual(['2027-03-31'])
  })

  it('crosses a year boundary', () => {
    expect(dueDatesBetween(weekly(5), '2026-12-28', '2027-01-03')).toEqual(['2027-01-01'])
    expect(dueDatesBetween(monthly(1), '2026-12-28', '2027-01-03')).toEqual(['2027-01-01'])
  })

  it('stays inside the days the rule is in force: from its start, up to the day before it ended', () => {
    const rule = weekly(4, { starts_on: '2026-11-26', ended_on: '2026-12-10' })
    expect(dueDatesBetween(rule, '2026-11-01', '2026-12-31')).toEqual(['2026-11-26', '2026-12-03'])
    // Ended on its own due day: that day is no longer one.
    expect(dueDatesBetween(weekly(4, { ended_on: '2026-12-03' }), '2026-12-01', '2026-12-31')).toEqual([])
    // Ended the day it started: never in force.
    expect(dueDatesBetween(weekly(4, { starts_on: '2026-11-26', ended_on: '2026-11-26' }), '2026-11-01', '2026-12-31')).toEqual([])
  })

  it('answers nothing for an empty window or a schedule without its day', () => {
    expect(dueDatesBetween(weekly(4), '2026-11-29', '2026-11-23')).toEqual([])
    expect(dueDatesBetween({ ...weekly(4), weekday: null }, '2026-11-23', '2026-11-29')).toEqual([])
    expect(dueDatesBetween({ ...monthly(15), month_day: null }, '2026-11-01', '2026-11-30')).toEqual([])
    expect(dueDatesBetween({ ...quarterly(2, 12), month: null }, '2026-01-01', '2026-12-31')).toEqual([])
    expect(dueDatesBetween({ ...yearly(2, 12), month: null }, '2026-01-01', '2026-12-31')).toEqual([])
  })
})

describe('fallsDueOn', () => {
  it('is true only on a due day in force', () => {
    expect(fallsDueOn(weekly(4), '2026-11-26')).toBe(true)
    expect(fallsDueOn(weekly(4), '2026-11-27')).toBe(false)
    expect(fallsDueOn(monthly(31), '2026-11-30')).toBe(true)
    expect(fallsDueOn(monthly(31), '2026-11-29')).toBe(false)
    expect(fallsDueOn(weekly(4, { starts_on: '2026-11-27' }), '2026-11-26')).toBe(false)
  })
})

describe('sameSchedule', () => {
  it('compares the cadence and its own fields only', () => {
    expect(sameSchedule(weekly(4), weekly(4, { starts_on: '2026-06-01' }))).toBe(true)
    expect(sameSchedule(weekly(4), weekly(5))).toBe(false)
    expect(sameSchedule(monthly(15), monthly(16))).toBe(false)
    expect(sameSchedule(weekly(4), monthly(4))).toBe(false)
    expect(sameSchedule(yearly(3, 31), yearly(3, 31))).toBe(true)
    expect(sameSchedule(yearly(3, 31), yearly(4, 31))).toBe(false)
    expect(sameSchedule(yearly(2, 12), quarterly(2, 12))).toBe(false)
  })
})

describe('scheduleFor', () => {
  it('keeps the fields the cadence uses and leaves the others null', () => {
    const all = { weekday: 4, month_day: 12, month: 2 }
    expect(scheduleFor('weekly', all)).toEqual({ cadence: 'weekly', weekday: 4, month_day: null, month: null })
    expect(scheduleFor('monthly', all)).toEqual({ cadence: 'monthly', weekday: null, month_day: 12, month: null })
    expect(scheduleFor('quarterly', all)).toEqual({ cadence: 'quarterly', weekday: null, month_day: 12, month: 2 })
    expect(scheduleFor('yearly', { ...all, month: 11 })).toEqual({ cadence: 'yearly', weekday: null, month_day: 12, month: 11 })
  })

  it('keeps a quarterly schedule as the first of its four months, whichever names it', () => {
    for (const month of [2, 5, 8, 11]) {
      expect(quarterlyMonths(month)).toEqual([2, 5, 8, 11])
      expect(scheduleFor('quarterly', { month, month_day: 12 }).month).toBe(2)
    }
    expect([1, 3, 4, 6, 12].map((month) => scheduleFor('quarterly', { month, month_day: 1 }).month)).toEqual([1, 3, 1, 3, 3])
  })
})
