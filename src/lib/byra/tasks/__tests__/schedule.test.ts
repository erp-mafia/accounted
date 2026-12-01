import { describe, expect, it } from 'vitest'
import { dueDatesBetween, fallsDueOn, sameSchedule, type TaskRuleDays } from '../schedule'

const weekly = (weekday: number, extra: Partial<TaskRuleDays> = {}): TaskRuleDays => ({
  cadence: 'weekly',
  weekday,
  month_day: null,
  starts_on: '2026-01-01',
  ended_on: null,
  ...extra,
})
const monthly = (monthDay: number, extra: Partial<TaskRuleDays> = {}): TaskRuleDays => ({
  cadence: 'monthly',
  weekday: null,
  month_day: monthDay,
  starts_on: '2026-01-01',
  ended_on: null,
  ...extra,
})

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
  it('compares the cadence and its day only', () => {
    expect(sameSchedule(weekly(4), weekly(4, { starts_on: '2026-06-01' }))).toBe(true)
    expect(sameSchedule(weekly(4), weekly(5))).toBe(false)
    expect(sameSchedule(monthly(15), monthly(16))).toBe(false)
    expect(sameSchedule(weekly(4), monthly(4))).toBe(false)
  })
})
