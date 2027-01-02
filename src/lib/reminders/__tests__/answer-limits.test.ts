import { describe, it, expect } from 'vitest'
import { isPromiseDay, promiseWindow, REMINDER_PROMISE_MAX_DAYS } from '../answer-limits'

const TODAY = '2027-02-10'

describe('the days a customer may say they pay', () => {
  it('runs from today to REMINDER_PROMISE_MAX_DAYS ahead, both included', () => {
    expect(REMINDER_PROMISE_MAX_DAYS).toBe(30)
    expect(promiseWindow(TODAY)).toEqual({ min: '2027-02-10', max: '2027-03-12' })
    expect(isPromiseDay('2027-02-10', TODAY)).toBe(true)
    expect(isPromiseDay('2027-03-12', TODAY)).toBe(true)
  })

  it('refuses a day outside it, one that does not exist, and anything that is not a day', () => {
    for (const value of ['2027-02-09', '2027-03-13', '2027-02-30', '2027-2-11', '2027-02-11T00:00:00Z', '', null, undefined, 20270211]) {
      expect(isPromiseDay(value, TODAY), String(value)).toBe(false)
    }
  })
})
