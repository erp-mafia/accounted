import { describe, expect, it } from 'vitest'
import { addDaysIso } from '@/lib/dates/iso'
import { buildTaskWeek, filterWeekByOwner, tickWindow, weekCounts, withTicks, type TaskRuleRow } from '../week'

const OWNER = 'user-owner'
const COLLEAGUE = 'user-colleague'
const GONE = 'user-gone'

const rule = (id: string, companyId: string, extra: Partial<TaskRuleRow> = {}): TaskRuleRow => ({
  id,
  company_id: companyId,
  title: 'Leverantörsreskontra',
  note: null,
  cadence: 'weekly',
  weekday: 4,
  month_day: null,
  month: null,
  assignee_user_id: OWNER,
  starts_on: '2026-10-01',
  ended_on: null,
  ...extra,
})

const companyNames = new Map([
  ['c-alfa', 'Alfa AB'],
  ['c-beta', 'Beta AB'],
])
const reach = new Map([
  ['c-alfa', new Set([OWNER, COLLEAGUE])],
  ['c-beta', new Set([OWNER])],
])

// Today is Friday 27 November 2026, in week 48 (Monday 23 November).
const TODAY = '2026-11-27'
const WEEK_48 = '2026-11-23'

describe('buildTaskWeek', () => {
  it('one rule on two clients shows on its day for each, with the day before it late and the day after open', () => {
    const week = buildTaskWeek({
      weekStart: WEEK_48,
      today: '2026-11-26',
      rules: [rule('r1', 'c-alfa', { starts_on: '2026-11-23' }), rule('r2', 'c-beta', { starts_on: '2026-11-23' })],
      ticks: [],
      companyNames,
      reach,
    })
    expect(week.weekLabel).toBe('2026-W48')
    expect(week.isCurrentWeek).toBe(true)
    const thursday = week.days[3]!
    expect(thursday.date).toBe('2026-11-26')
    expect(thursday.tasks.map((t) => [t.companyName, t.title, t.ownerId, t.late])).toEqual([
      ['Alfa AB', 'Leverantörsreskontra', OWNER, false],
      ['Beta AB', 'Leverantörsreskontra', OWNER, false],
    ])
    expect(week.days.filter((d) => d.tasks.length > 0)).toHaveLength(1)
    expect(week.late).toEqual([])
  })

  it('a tick marks the day done with who and when; an open past day is late', () => {
    const week = buildTaskWeek({
      weekStart: WEEK_48,
      today: TODAY,
      rules: [rule('r1', 'c-alfa'), rule('r2', 'c-beta')],
      ticks: [{ rule_id: 'r1', occurrence_date: '2026-11-26', done_by: COLLEAGUE, done_at: '2026-11-26T13:02:00Z' }],
      companyNames,
      reach,
    })
    const [alfa, beta] = week.days[3]!.tasks
    expect(alfa!.done).toEqual({ byId: COLLEAGUE, at: '2026-11-26T13:02:00Z' })
    expect(alfa!.late).toBe(false)
    expect(beta!.done).toBeNull()
    expect(beta!.late).toBe(true)
  })

  it('lists the days left undone in earlier weeks as late on the current week, oldest first, within the lookback', () => {
    const week = buildTaskWeek({
      weekStart: WEEK_48,
      today: TODAY,
      rules: [rule('r1', 'c-alfa', { starts_on: '2026-11-05' })],
      ticks: [{ rule_id: 'r1', occurrence_date: '2026-11-12', done_by: OWNER, done_at: '2026-11-12T08:00:00Z' }],
      companyNames,
      reach,
    })
    expect(week.late.map((t) => t.dueDate)).toEqual(['2026-11-05', '2026-11-19'])
    expect(week.late.every((t) => t.late)).toBe(true)

    // Thirteen weeks back and no further.
    const old = buildTaskWeek({ weekStart: WEEK_48, today: TODAY, rules: [rule('r1', 'c-alfa', { starts_on: '2026-01-01' })], ticks: [], companyNames, reach })
    expect(old.late).toHaveLength(13)
    expect(old.late[0]!.dueDate).toBe('2026-08-27')
  })

  it('a removed or rescheduled rule leaves the late list, and its own weeks keep its days', () => {
    // Ended today (Friday): its undone Thursdays are no longer something to do.
    const ended = rule('r1', 'c-alfa', { starts_on: '2026-11-05', ended_on: TODAY })
    const current = buildTaskWeek({ weekStart: WEEK_48, today: TODAY, rules: [ended], ticks: [], companyNames, reach })
    expect(current.late).toEqual([])
    // Thursday of this week was before the end: it stays on its day.
    expect(current.days[3]!.tasks.map((t) => t.dueDate)).toEqual(['2026-11-26'])
    const past = buildTaskWeek({ weekStart: '2026-11-16', today: TODAY, rules: [ended], ticks: [], companyNames, reach })
    expect(past.days[3]!.tasks.map((t) => [t.dueDate, t.late])).toEqual([['2026-11-19', true]])
  })

  it('another week has no late list, and marks its own open past days late', () => {
    const past = buildTaskWeek({ weekStart: '2026-11-16', today: TODAY, rules: [rule('r1', 'c-alfa')], ticks: [], companyNames, reach })
    expect(past.isCurrentWeek).toBe(false)
    expect(past.late).toEqual([])
    expect(past.days[3]!.tasks[0]!.late).toBe(true)

    const next = buildTaskWeek({ weekStart: '2026-11-30', today: TODAY, rules: [rule('r1', 'c-alfa')], ticks: [], companyNames, reach })
    expect(next.late).toEqual([])
    expect(next.days[3]!.tasks[0]!.late).toBe(false)
  })

  it('a yearly task left undone stays late past the quarter the others do, until it is ticked', () => {
    const bokslut = rule('r1', 'c-alfa', { cadence: 'yearly', weekday: null, month: 3, month_day: 31, starts_on: '2026-01-01' })
    const open = buildTaskWeek({ weekStart: WEEK_48, today: TODAY, rules: [bokslut], ticks: [], companyNames, reach })
    expect(open.late.map((t) => t.dueDate)).toEqual(['2026-03-31'])
    const ticked = buildTaskWeek({
      weekStart: WEEK_48,
      today: TODAY,
      rules: [bokslut],
      ticks: [{ rule_id: 'r1', occurrence_date: '2026-03-31', done_by: OWNER, done_at: '2026-04-01T08:00:00Z' }],
      companyNames,
      reach,
    })
    expect(ticked.late).toEqual([])
  })

  it('a quarterly or yearly task left undone never leaves the late list before it falls due again', () => {
    const start = { weekday: null, month: 2, starts_on: '2025-01-01' }
    for (const schedule of [
      { ...start, cadence: 'quarterly' as const, month_day: 12 },
      { ...start, cadence: 'quarterly' as const, month: 1, month_day: 31 },
      { ...start, cadence: 'yearly' as const, month_day: 29 },
    ]) {
      for (let monday = '2027-03-01'; monday < '2028-03-06'; monday = addDaysIso(monday, 7)) {
        const week = buildTaskWeek({ weekStart: monday, today: monday, rules: [rule('r1', 'c-alfa', schedule)], ticks: [], companyNames, reach })
        const shown = [...week.late, ...week.days.flatMap((d) => d.tasks)]
        expect(shown.length, `${schedule.cadence} ${monday}`).toBeGreaterThan(0)
      }
    }
  })

  it('a monthly rule on the 31st falls on the last day of November', () => {
    const week = buildTaskWeek({
      weekStart: '2026-11-30',
      today: TODAY,
      rules: [rule('r1', 'c-alfa', { cadence: 'monthly', weekday: null, month_day: 31, title: 'Lönespecar' })],
      ticks: [],
      companyNames,
      reach,
    })
    expect(week.days[0]!.tasks.map((t) => t.title)).toEqual(['Lönespecar'])
  })

  it('shows no owner for one who no longer reaches the client, and leaves out clients the caller does not reach', () => {
    const week = buildTaskWeek({
      weekStart: WEEK_48,
      today: TODAY,
      rules: [rule('r1', 'c-beta', { assignee_user_id: GONE }), rule('r2', 'c-hidden')],
      ticks: [],
      companyNames,
      reach,
    })
    expect(week.days[3]!.tasks.map((t) => [t.companyId, t.ownerId])).toEqual([['c-beta', null]])
  })
})

describe('filterWeekByOwner and weekCounts', () => {
  const week = buildTaskWeek({
    weekStart: WEEK_48,
    today: TODAY,
    rules: [
      rule('r1', 'c-alfa', { starts_on: '2026-11-19' }),
      rule('r2', 'c-alfa', { assignee_user_id: COLLEAGUE, title: 'Avstämning', weekday: 1, starts_on: WEEK_48 }),
      rule('r3', 'c-beta', { assignee_user_id: GONE, weekday: 2, starts_on: WEEK_48 }),
    ],
    ticks: [{ rule_id: 'r2', occurrence_date: '2026-11-23', done_by: COLLEAGUE, done_at: '2026-11-23T09:00:00Z' }],
    companyNames,
    reach,
  })

  it('keeps one person\'s tasks, or the ones without an owner', () => {
    const owners = filterWeekByOwner(week, { kind: 'person', userId: OWNER })
    expect(owners.days.flatMap((d) => d.tasks).map((t) => t.ruleId)).toEqual(['r1'])
    expect(owners.late.map((t) => t.ruleId)).toEqual(['r1'])
    const none = filterWeekByOwner(week, { kind: 'none' })
    expect(none.days.flatMap((d) => d.tasks).map((t) => t.ruleId)).toEqual(['r3'])
    expect(filterWeekByOwner(week, { kind: 'all' })).toBe(week)
  })

  it('counts the week\'s tasks, the done ones and every late one', () => {
    // r2 Monday (done), r3 Tuesday (late), r1 Thursday (late); r1's 19 November from last week is late too.
    expect(weekCounts(week)).toEqual({ tasks: 3, done: 1, late: 3 })
  })

  it('a tick made on the page marks the task done and no longer late, in the late list too', () => {
    const lastWeek = week.late[0]!
    const thursday = week.days[3]!.tasks[0]!
    const ticked = withTicks(
      week,
      new Map([
        [lastWeek.key, { byId: OWNER, at: '2026-11-27T10:00:00Z' }],
        [thursday.key, { byId: OWNER, at: '2026-11-27T10:01:00Z' }],
      ]),
      TODAY,
    )
    expect(ticked.late[0]).toMatchObject({ done: { byId: OWNER }, late: false })
    expect(weekCounts(ticked)).toEqual({ tasks: 3, done: 2, late: 1 })
    // Taking a tick back makes it late again.
    const undone = withTicks(ticked, new Map([[thursday.key, null]]), TODAY)
    expect(undone.days[3]!.tasks[0]).toMatchObject({ done: null, late: true })
  })
})

describe('tickWindow', () => {
  it('reads the thirteen weeks before the current week, and only the shown week otherwise', () => {
    expect(tickWindow(WEEK_48, TODAY)).toEqual({ from: '2026-08-24', to: '2026-11-29', yearlyFrom: '2025-11-24' })
    expect(tickWindow('2026-11-30', TODAY)).toEqual({ from: '2026-11-30', to: '2026-12-06', yearlyFrom: '2026-11-30' })
  })
})
