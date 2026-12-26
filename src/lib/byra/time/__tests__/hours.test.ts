import { describe, expect, it } from 'vitest'
import { billableAfter, billableShare, formatHours, parseHoursInput, sumHours } from '../hours'
import { activityChoices } from '../activities'

describe('parseHoursInput', () => {
  it.each([
    ['1,5', 1.5],
    ['1.5', 1.5],
    [' 2 ', 2],
    ['1:30', 1.5],
    ['0:20', 0.33],
    ['45 min', 0.75],
    ['90m', 1.5],
    ['2 h', 2],
    ['24', 24],
  ])('reads %s', (text, hours) => {
    expect(parseHoursInput(text)).toBe(hours)
  })

  it.each(['', '0', '-1', '24,5', '25:00', '1:75', 'tre', '1,5,5'])('refuses %s', (text) => {
    expect(parseHoursInput(text)).toBeNull()
  })
})

describe('hours', () => {
  it('writes back what it reads', () => {
    expect(formatHours(1.5, 'sv')).toBe('1,5')
    expect(formatHours(1.5, 'en')).toBe('1.5')
    expect(formatHours(2, 'sv')).toBe('2')
    for (const hours of [0.25, 1.33, 7.75]) expect(parseHoursInput(formatHours(hours, 'sv'))).toBe(hours)
  })

  it('adds up without binary drift', () => {
    expect(sumHours([0.1, 0.2])).toBe(0.3)
    expect(sumHours(Array.from({ length: 10 }, () => 0.1))).toBe(1)
  })

  it('counts the billable share of the worked hours, and none without them', () => {
    expect(billableShare(31, 37)).toBe(84)
    expect(billableShare(0, 8)).toBe(0)
    expect(billableShare(0, 0)).toBeNull()
  })

  it('lets hours to bill follow the hours until they are set apart', () => {
    expect(billableAfter({ hours: 2, billable_hours: 2 }, 3)).toBe(3)
    expect(billableAfter({ hours: 2, billable_hours: 0 }, 3)).toBe(0)
    expect(billableAfter({ hours: 2, billable_hours: 1.5 }, 3)).toBe(1.5)
  })
})

describe('activityChoices', () => {
  it('puts what the person has used first, once whatever its case', () => {
    const choices = activityChoices('client', ['Årsstämma', 'lön'], 'sv')
    expect(choices.slice(0, 3)).toEqual(['Årsstämma', 'lön', 'Löpande bokföring'])
    expect(choices.filter((name) => name.toLowerCase() === 'lön')).toHaveLength(1)
  })
})
