import { describe, expect, it } from 'vitest'
import { nextRunDayOf, standingWeeklyRun } from '../first-thing-facts'

const now = new Date('2026-12-26T12:00:00Z')
const choice = { day: 'mon', time: '07:00' }

describe('standingWeeklyRun', () => {
  it('stands while the first run can still be ahead, and for as long as runs are seen', () => {
    expect(standingWeeklyRun({ choice, askedAt: '2026-12-20T12:00:00Z', begun: true, runSeen: false, now })).toEqual(choice)
    expect(standingWeeklyRun({ choice, askedAt: '2026-10-01T12:00:00Z', begun: false, runSeen: true, now })).toEqual(choice)
  })

  it('is offered again when the text was never sent: pressing the button schedules nothing', () => {
    expect(standingWeeklyRun({ choice, askedAt: '2026-12-26T11:00:00Z', begun: false, runSeen: false, now })).toBeNull()
  })

  it('is offered again when no run ever came', () => {
    expect(standingWeeklyRun({ choice, askedAt: '2026-12-18T11:00:00Z', begun: true, runSeen: false, now })).toBeNull()
    expect(standingWeeklyRun({ choice, askedAt: null, begun: true, runSeen: false, now })).toBeNull()
  })

  it('reads no choice, or a day that is none, as none', () => {
    expect(standingWeeklyRun({ choice: undefined, askedAt: '2026-12-25T12:00:00Z', begun: false, runSeen: true, now })).toBeNull()
    expect(standingWeeklyRun({ choice: { day: 'someday', time: '07:00' }, askedAt: '2026-12-25T12:00:00Z', begun: false, runSeen: true, now })).toBeNull()
  })
})

describe('nextRunDayOf', () => {
  it('names the next run only once a scheduled one has been seen', () => {
    const weekly = { day: 'mon' as const, time: '07:00' }
    expect(nextRunDayOf(weekly, false, now)).toBeNull()
    expect(nextRunDayOf(null, true, now)).toBeNull()
    expect(nextRunDayOf(weekly, true, now)).toBe('2026-12-28')
  })
})
