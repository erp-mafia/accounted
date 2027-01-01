import { describe, expect, it } from 'vitest'
import { overwrittenAbsence, overwrittenAbsenceFor, overwrittenDates } from '../overwritten-days'

const row = (absence_date: string, hours: string, notes: string | null = null) => ({ absence_date, hours, notes }) as never

describe('overwrittenAbsence', () => {
  it('states in full the registered days that get other hours or lose their note', () => {
    const registered = [
      row('2026-12-14', '8.00'),
      row('2026-12-15', '2.00'),
      row('2026-12-16', '8.00', 'Tandläkare'),
      row('2026-12-17', '4.00', 'Hemma'),
      row('2026-12-18', '8.00', 'Hemma'),
      row('2026-12-21', '2.00', 'Tandläkare'),
    ]
    const dates = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']
    expect(overwrittenAbsence(registered, { dates, hours: 8, notes: 'Hemma' })).toEqual([
      { absence_date: '2026-12-15', hours: 2, notes: null },
      { absence_date: '2026-12-16', hours: 8, notes: 'Tandläkare' },
      { absence_date: '2026-12-17', hours: 4, notes: 'Hemma' },
    ])
    expect(overwrittenAbsence([row('2026-12-14', '13.34')], { dates, hours: 13.335 })).toEqual([])
  })
})

describe('overwrittenAbsenceFor', () => {
  const registered = [row('2026-12-14', '8.00'), row('2026-12-15', '2.00', 'Tandläkare'), row('2026-12-21', '2.00')]
  const dates = ['2026-12-14', '2026-12-15', '2026-12-16']

  it('tells a key without payroll:read the same dates whatever hours it tries', () => {
    for (const hours of [1, 2, 8]) {
      expect(overwrittenAbsenceFor(['payroll:write'], registered, { dates, hours })).toEqual({ overwritten_dates: ['2026-12-14', '2026-12-15'] })
    }
    expect(overwrittenAbsenceFor(['payroll:write'], registered, { dates: ['2026-12-16'], hours: 8 })).toEqual({})
    expect(overwrittenDates([])).toEqual({})
  })

  it('tells a key with payroll:read, and the app’s own chat, what changes', () => {
    const told = { overwritten_days: [{ absence_date: '2026-12-15', hours: 2, notes: 'Tandläkare' }] }
    for (const scopes of [['payroll:write', 'payroll:read'], undefined]) {
      expect(overwrittenAbsenceFor(scopes, registered, { dates, hours: 8 })).toEqual(told)
      expect(overwrittenAbsenceFor(scopes, registered, { dates: ['2026-12-14'], hours: 8 })).toEqual({})
    }
  })
})
