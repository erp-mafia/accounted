import { describe, expect, it } from 'vitest'
import { overwrittenAbsence, overwrittenAbsenceFor, overwrittenDates, storedPreviewFor } from '../overwritten-days'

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

describe('storedPreviewFor', () => {
  const LISTS = ['pending_operations:read', 'payroll:write']
  const replaces = { hours: 6, shifts: [{ start_time: '10:00', end_time: '16:00' }], notes: 'Butik' }
  const day = (work_date: string) => ({ work_date, hours: 8, start_time: null, end_time: null, shifts: [], notes: 'Lager', carried_to_run_id: null })
  const person = { employee_id: 'emp-1', employee_name: 'Omar Haddad' }
  const reported = { worked_hours_report_id: 'rep-1', decision: 'approve', ...person, work_date: '2026-12-12', hours: 7.5, days_to_register: 1, decision_note: 'Tack' }
  const requested = { absence_request_id: 'req-1', decision: 'approve', ...person, absence_type: 'vab', date_from: '2026-12-18', date_to: '2026-12-21', hours_per_day: 4 }
  const registering = { ...person, absence_type: 'sick', from: '2026-12-14', to: '2026-12-15', carried_to_run_id: 'run-1' }
  const absent = [{ absence_date: '2026-12-15', hours: 2, notes: 'Tandläkare' }]

  // What is stored for the approver, and what a key that may not read payroll gets of it.
  const PROPOSALS: Array<[type: string, stored: Record<string, unknown>, held: Record<string, unknown>]> = [
    [
      'set_worked_days',
      { ...person, count: 2, days: [{ ...day('2026-12-01'), replaces }, day('2026-12-02')] },
      { ...person, count: 2, days: [day('2026-12-01'), day('2026-12-02')], overwritten_dates: ['2026-12-01'] },
    ],
    ['register_absence', { ...registering, notes: 'Feber', overwritten_days: absent }, { ...registering, overwritten_dates: ['2026-12-15'] }],
    [
      'decide_absence_request',
      { ...requested, overwritten_days: absent, employee_note: 'Hämtar från förskolan' },
      { ...requested, overwritten_dates: ['2026-12-15'] },
    ],
    [
      'decide_worked_hours_report',
      { ...reported, start_time: '10:00', end_time: '16:00', shifts: replaces.shifts, notes: 'Butik', carried_to_run_id: 'run-1', replaces, employee_note: null },
      { ...reported, overwritten_dates: ['2026-12-12'] },
    ],
  ]

  it.each(PROPOSALS)('%s: a key without payroll:read gets which dates are written over, and nothing they hold', (type, stored, held) => {
    expect(storedPreviewFor(LISTS, type, stored)).toStrictEqual(held)
    // Read with payroll:read, or by a member in the app, it is as it was stored.
    expect(storedPreviewFor([...LISTS, 'payroll:read'], type, stored)).toBe(stored)
    expect(storedPreviewFor(undefined, type, stored)).toBe(stored)
  })

  it('leaves what such a key proposed itself as it was: the dates, and the times the employee reported', () => {
    const own = { ...reported, start_time: '16:00', end_time: '23:30', shifts: [{ start_time: '16:00', end_time: '23:30' }], overwritten_dates: ['2026-12-12'] }
    expect(storedPreviewFor(LISTS, 'decide_worked_hours_report', own)).toStrictEqual(own)
    const days = { ...person, days: [day('2026-12-01')], overwritten_dates: ['2026-12-01'] }
    expect(storedPreviewFor(LISTS, 'set_worked_days', days)).toStrictEqual(days)
  })

  it('names no date when nothing registered goes, and leaves other proposals alone', () => {
    expect(storedPreviewFor(LISTS, 'register_absence', registering)).toStrictEqual(registering)
    expect(storedPreviewFor(LISTS, 'decide_worked_hours_report', { ...reported, notes: 'Butik', employee_note: 'Stängde själv' })).toStrictEqual(reported)
    expect(storedPreviewFor(LISTS, 'set_worked_days', { ...person, days: [day('2026-12-02')] })).toStrictEqual({ ...person, days: [day('2026-12-02')] })
    const other = { replaces: { id: 'entry-1' }, notes: 'Hyra', employee_note: 'x' }
    expect(storedPreviewFor(LISTS, 'create_voucher', other)).toBe(other)
    // An odd one is listed as it is, not a reason to fail the whole list.
    const odd = { ...person, days: 'x', overwritten_days: null }
    expect(storedPreviewFor(LISTS, 'set_worked_days', odd)).toStrictEqual({ ...person, days: 'x' })
  })
})
