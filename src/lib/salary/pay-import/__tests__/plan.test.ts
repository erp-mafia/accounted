/**
 * What a pay file becomes in the registers (lib/salary/pay-import/plan.ts):
 * people matched on the employee number, standard codes routed, pay codes
 * resolved through a choice, a saved mapping or a pay type of the same code,
 * the OB and overtime guard, rows added together, and what is left out.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { PayInputPayType } from '../../pay-inputs'
import { planPayImport, type PlanEmployee, type PlanInput } from '../plan'
import type { ParsedPayFile, PayFileTransaction } from '../types'

const OMAR = '11111111-1111-4111-8111-111111111111'
const SARA = '22222222-2222-4222-8222-222222222222'
const LINNEA = '33333333-3333-4333-8333-333333333333'
const OB1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OB2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OLD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SJUK = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const EMPLOYEES: PlanEmployee[] = [
  { id: OMAR, name: 'Omar Haddad', employee_number: '117', salary_type: 'hourly', hours_per_week: 40, workdays_per_week: 5 },
  { id: SARA, name: 'Sara Nilsson', employee_number: 'A-101', salary_type: 'monthly', hours_per_week: 40, workdays_per_week: 5 },
  { id: LINNEA, name: 'Linnea Sjö', employee_number: null, salary_type: 'hourly', hours_per_week: 30, workdays_per_week: 5 },
]

const payType = (id: string, code: string, item_type = 'other', is_active = true): PayInputPayType => ({
  id,
  code,
  name: code,
  item_type,
  account_number: null,
  default_unit_price: 38.5,
  is_active,
})
const PAY_TYPES = [payType(OB1, 'OB1'), payType(OB2, 'OB2'), payType(OLD, 'GML', 'other', false), payType(SJUK, 'SJ', 'sick_day2_14')]

let position = 0
beforeEach(() => {
  position = 0
})
function t(fields: Partial<PayFileTransaction> & Pick<PayFileTransaction, 'code'>): PayFileTransaction {
  position += 1
  return {
    position,
    section: 'pay',
    name: null,
    employeeNumber: '117',
    date: '2026-11-14',
    from: null,
    to: null,
    startTime: null,
    endTime: null,
    startsNextDay: null,
    quantity: null,
    unitPrice: null,
    amount: null,
    extentPercent: null,
    dimensions: {},
    ...fields,
  }
}

function file(transactions: PayFileTransaction[], people: Record<string, string> = {}): ParsedPayFile {
  return { format: 'paxml', version: '2.0', program: 'Planday', orgNumber: null, people, transactions, problems: [] }
}

function plan(transactions: PayFileTransaction[], overrides: Partial<PlanInput> = {}) {
  return planPayImport({
    file: file(transactions, overrides.file?.people),
    source: 'planday',
    employees: EMPLOYEES,
    payTypes: PAY_TYPES,
    savedMappings: new Map(),
    premiumRules: { ob: false, overtime: false },
    ...overrides,
    ...(overrides.file ? { file: overrides.file } : {}),
  })
}

describe('people', () => {
  it('matches the file number on the employee number, whatever its case', () => {
    const p = plan([t({ code: 'OB1', quantity: 2 }), t({ code: 'OB1', quantity: 1, employeeNumber: 'a-101' })])
    expect(p.people.map((x) => [x.number, x.employee_id, x.matched_by])).toEqual([
      ['117', OMAR, 'number'],
      ['a-101', SARA, 'number'],
    ])
    expect(p.blocking).toEqual([])
  })

  it('asks about someone no employee carries the number of, suggesting the one with the file\'s name', () => {
    const p = plan([t({ code: 'OB1', quantity: 2, employeeNumber: '107' })], { file: file([t({ code: 'OB1', quantity: 2, employeeNumber: '107' })], { '107': 'Linnea Sjö' }) })
    expect(p.people[0]).toMatchObject({ number: '107', employee_id: null, suggestion: LINNEA })
    expect(p.blocking).toEqual([{ reason: 'employee_unresolved', number: '107' }])
    expect(p.pay_inputs).toEqual([])
  })

  it('takes the choice: the employee, and keeps the number for an employee without one', () => {
    const rows = [t({ code: 'OB1', quantity: 2, employeeNumber: '107' })]
    const p = plan(rows, { decisions: { employees: { '107': { employee_id: LINNEA, save_number: true } } } })
    expect(p.people[0]).toMatchObject({ employee_id: LINNEA, matched_by: 'decision', save_number: true })
    expect(p.pay_inputs).toEqual([{ employee_id: LINNEA, pay_type_code: 'OB1', date: '2026-11-14', quantity: 2 }])
  })

  it('leaves out the rows of someone skipped', () => {
    const p = plan([t({ code: 'OB1', quantity: 2, employeeNumber: '107' })], { decisions: { employees: { '107': { skip: true } } } })
    expect(p.blocking).toEqual([])
    expect(p.left_out).toEqual([{ reason: 'employee_skipped', code: 'OB1', employee_number: '107', rows: 1 }])
  })
})

describe('codes', () => {
  it('routes worked hours, absence and paid vacation by the standard codes', () => {
    const p = plan([
      t({ section: 'time', code: 'ARB', quantity: 8, startTime: '16:00:00', endTime: '00:00:00' }),
      t({ section: 'time', code: 'SJK', date: '2026-11-03', quantity: 8 }),
      t({ section: 'time', code: 'VAB', date: '2026-11-04' }),
      t({ section: 'time', code: 'SEM', date: '2026-11-20' }),
      t({ section: 'pay', code: 'TIMLÖN', quantity: 160 }),
    ])
    expect(p.codes.map((c) => [c.code, c.route, c.absence_type])).toEqual([
      ['ARB', 'worked', null],
      ['SJK', 'absence', 'sick'],
      ['VAB', 'absence', 'vab'],
      ['SEM', 'absence', 'vacation'],
      ['TIMLÖN', 'base_pay', null],
    ])
    expect(p.worked).toEqual([
      { employee_id: OMAR, days: [{ work_date: '2026-11-14', hours: 8, start_time: '16:00:00', end_time: '00:00:00', shifts: null, notes: null }] },
    ])
    expect(p.absence).toEqual([
      { employee_id: OMAR, absence_type: 'sick', from: '2026-11-03', to: '2026-11-03', hours_per_day: 8, include_weekends: true },
      { employee_id: OMAR, absence_type: 'vab', from: '2026-11-04', to: '2026-11-04', hours_per_day: null, include_weekends: true },
      { employee_id: OMAR, absence_type: 'vacation', from: '2026-11-20', to: '2026-11-20', hours_per_day: null, include_weekends: true },
    ])
    expect(p.left_out.map((l) => [l.reason, l.code])).toEqual([['base_pay', 'TIMLÖN']])
  })

  it('takes paid vacation as whole days and leaves part of a day out', () => {
    const p = plan([
      // Linnea's scheduled day is 6 hours (30 a week over 5 days).
      t({ section: 'time', code: 'SEM_BET', date: '2026-11-23', quantity: 6, employeeNumber: 'L1' }),
      t({ section: 'time', code: 'SEM_BET', date: '2026-11-24', quantity: 6, employeeNumber: 'L1' }),
      t({ section: 'time', code: 'SEM_BET', date: '2026-11-25', quantity: 3, employeeNumber: 'L1' }),
      t({ section: 'time', code: 'SEM', date: null, from: '2026-12-07', to: '2026-12-11', extentPercent: 50, employeeNumber: 'L1' }),
      t({ section: 'time', code: 'SEM', date: null, from: '2026-12-14', to: '2026-12-18', employeeNumber: 'L1' }),
    ], { decisions: { employees: { L1: { employee_id: LINNEA, save_number: false } } } })
    expect(p.absence).toEqual([
      { employee_id: LINNEA, absence_type: 'vacation', from: '2026-12-14', to: '2026-12-18', hours_per_day: null, include_weekends: false },
      { employee_id: LINNEA, absence_type: 'vacation', from: '2026-11-23', to: '2026-11-24', hours_per_day: null, include_weekends: true },
    ])
    expect(p.left_out).toEqual([
      { reason: 'vacation_part_day', code: 'SEM_BET', employee_number: 'L1', rows: 1 },
      { reason: 'vacation_part_day', code: 'SEM', employee_number: 'L1', rows: 1 },
    ])
  })

  it('leaves saved, unpaid and advance vacation out by name', () => {
    const p = plan([
      t({ section: 'time', code: 'SEM_SPA', date: '2026-11-20' }),
      t({ section: 'time', code: 'SEM_OBE', date: '2026-11-23' }),
      t({ section: 'time', code: 'SEM_FÖR', date: '2026-11-24' }),
    ])
    expect(p.absence).toEqual([])
    expect(p.left_out.map((l) => [l.reason, l.code])).toEqual([
      ['vacation', 'SEM_SPA'],
      ['vacation', 'SEM_OBE'],
      ['vacation', 'SEM_FÖR'],
    ])
  })

  it('resolves a pay code by the choice, then the saved mapping, then a pay type of the same code', () => {
    const p = plan(
      [t({ code: '310', quantity: 1 }), t({ code: '320', quantity: 1 }), t({ code: 'ob1', quantity: 1 }), t({ code: '999', quantity: 1 })],
      {
        savedMappings: new Map([['320', OB2], ['310', OB2]]),
        decisions: { codes: { '310': { pay_type_id: OB1 } } },
      },
    )
    expect(p.codes.map((c) => [c.code, c.resolution])).toEqual([
      ['310', { kind: 'decided', pay_type_id: OB1 }],
      ['320', { kind: 'saved', pay_type_id: OB2 }],
      ['ob1', { kind: 'same_code', pay_type_id: OB1 }],
      ['999', { kind: 'unresolved' }],
    ])
    expect(p.blocking).toEqual([{ reason: 'code_unresolved', code: '999' }])
  })

  it('does not match a switched-off pay type by its code, and refuses one chosen or saved', () => {
    const p = plan([t({ code: 'GML', quantity: 1 }), t({ code: '1', quantity: 1 }), t({ code: '2', quantity: 1 })], {
      savedMappings: new Map([['1', OLD]]),
      decisions: { codes: { '2': { pay_type_id: SJUK } } },
    })
    expect(p.blocking).toEqual([
      { reason: 'code_unresolved', code: 'GML' },
      { reason: 'pay_type_unusable', code: '1', pay_type_id: OLD, why: 'inactive' },
      { reason: 'pay_type_unusable', code: '2', pay_type_id: SJUK, why: 'not_allowed' },
    ])
  })

  it('leaves out a code the person or the saved mapping skips', () => {
    const p = plan([t({ code: '510', amount: 100 }), t({ code: '520', amount: 100 })], {
      savedMappings: new Map([['520', null]]),
      decisions: { codes: { '510': { skip: true } } },
    })
    expect(p.blocking).toEqual([])
    expect(p.pay_inputs).toEqual([])
    expect(p.left_out.map((l) => l.code)).toEqual(['510', '520'])
  })

  it('stores a code made into a new pay type under the new code, and asks for a price hours need', () => {
    const rows = [t({ code: 'ÖT1', quantity: 3 })]
    const withoutPrice = plan(rows, { decisions: { codes: { 'ÖT1': { create: { code: 'OT1', name: 'Övertid', item_type: 'overtime' } } } } })
    expect(withoutPrice.blocking).toEqual([{ reason: 'price_missing', code: 'ÖT1' }])
    const withPrice = plan(rows, {
      decisions: { codes: { 'ÖT1': { create: { code: 'OT1', name: 'Övertid', item_type: 'overtime', default_unit_price: 250 } } } },
    })
    expect(withPrice.blocking).toEqual([])
    expect(withPrice.pay_inputs).toEqual([{ employee_id: OMAR, pay_type_code: 'OT1', date: '2026-11-14', quantity: 3 }])
  })

  it('stops an OB code while the company\'s OB rules are on, and an overtime code while overtime rules are', () => {
    const rows = [t({ code: 'OB1', quantity: 2 }), t({ code: 'ÖT1', quantity: 1 })]
    const decisions = { codes: { 'ÖT1': { pay_type_id: OB2 } } }
    expect(plan(rows, { decisions, premiumRules: { ob: true, overtime: false } }).blocking).toEqual([
      { reason: 'premium_twice', kind: 'ob', code: 'OB1' },
    ])
    expect(plan(rows, { decisions, premiumRules: { ob: false, overtime: true } }).blocking).toEqual([
      { reason: 'premium_twice', kind: 'overtime', code: 'ÖT1' },
    ])
    expect(plan(rows, { decisions }).blocking).toEqual([])
  })
})

describe('rows', () => {
  it('adds up rows of one employee, date and pay type, and keeps a different price apart', () => {
    const p = plan([
      t({ code: 'OB1', quantity: 2 }),
      t({ code: 'OB1', quantity: 1.5 }),
      t({ code: 'OB1', quantity: 1, unitPrice: 50 }),
      t({ code: 'OB1', amount: 100 }),
    ])
    expect(p.pay_inputs).toEqual([
      { employee_id: OMAR, pay_type_code: 'OB1', date: '2026-11-14', quantity: 3.5 },
      { employee_id: OMAR, pay_type_code: 'OB1', date: '2026-11-14', quantity: 1, unit_price: 50, external_ref: 'rad 3' },
      { employee_id: OMAR, pay_type_code: 'OB1', date: '2026-11-14', amount: 100, external_ref: 'rad 4' },
    ])
  })

  it('makes one worked day of two shifts and keeps when each was worked', () => {
    const morning = t({ section: 'time', code: 'ARB', quantity: 4, startTime: '08:00:00', endTime: '12:00:00' })
    const evening = t({ section: 'time', code: 'ARB', quantity: 3.5, startTime: '17:00:00', endTime: '20:30:00' })
    const day = {
      work_date: '2026-11-14',
      hours: 7.5,
      start_time: '08:00:00',
      end_time: '20:30:00',
      shifts: [
        { start_time: '08:00:00', end_time: '12:00:00' },
        { start_time: '17:00:00', end_time: '20:30:00' },
      ],
      notes: '2 pass',
    }
    expect(plan([morning, evening]).worked[0].days).toEqual([day])
    // Rows in another order are the same day.
    expect(plan([evening, morning]).worked[0].days).toEqual([day])
  })

  it('reads a night with a break in the order of the file, over midnight', () => {
    const p = plan([
      t({ section: 'time', code: 'ARB', quantity: 4, startTime: '22:00:00', endTime: '02:00:00' }),
      t({ section: 'time', code: 'ARB', quantity: 3.5, startTime: '02:30:00', endTime: '06:00:00' }),
    ])
    expect(p.worked[0].days[0]).toMatchObject({ start_time: '22:00:00', end_time: '06:00:00', shifts: [{ start_time: '22:00:00' }, { start_time: '02:30:00' }] })
  })

  it('keeps the end of one night and the start of the next on the date they have', () => {
    const p = plan([
      t({ section: 'time', code: 'ARB', quantity: 4, startTime: '02:00:00', endTime: '06:00:00' }),
      t({ section: 'time', code: 'ARB', quantity: 4.5, startTime: '22:00:00', endTime: '02:30:00' }),
    ], { premiumRules: { ob: true, overtime: false } })
    expect(p.worked[0].days[0]).toMatchObject({ hours: 8.5, shifts: [{ start_time: '02:00:00' }, { start_time: '22:00:00' }] })
    expect(p.dates_to_check).toEqual([])
  })

  describe('a shift after midnight', () => {
    const premiumRules = { ob: true, overtime: false }
    const row = (startTime: string, endTime: string, startsNextDay: boolean | null = null) =>
      t({ section: 'time', code: 'ARB', quantity: 3, startTime, endTime, startsNextDay })
    const starts = (p: ReturnType<typeof plan>) => p.worked[0].days[0].shifts?.map((shift) => shift.start_time)

    it('is the night after\'s in the order of the file, and the day is named with how it was read', () => {
      const p = plan([row('20:00:00', '23:00:00'), row('01:00:00', '04:00:00')], { premiumRules })
      expect(starts(p)).toEqual(['20:00:00', '01:00:00'])
      expect(p.dates_to_check).toEqual([
        {
          employee_id: OMAR,
          work_date: '2026-11-14',
          read_as: [
            { date: '2026-11-14', start_time: '20:00:00', end_time: '23:00:00' },
            { date: '2026-11-15', start_time: '01:00:00', end_time: '04:00:00' },
          ],
        },
      ])
    })

    it('is that morning\'s when the night would have had a break of more than four hours, named as well', () => {
      const p = plan([row('18:00:00', '21:00:00'), row('03:00:00', '06:00:00')], { premiumRules })
      expect(starts(p)).toEqual(['03:00:00', '18:00:00'])
      expect(p.dates_to_check[0].read_as.map((shift) => shift.date)).toEqual(['2026-11-14', '2026-11-14'])
    })

    it('has the date the file gives it, whatever the order of the rows, and there is nothing to ask', () => {
      const evening = () => row('20:00:00', '23:00:00', false)
      for (const [startsNextDay, order] of [[true, ['20:00:00', '01:00:00']], [false, ['01:00:00', '20:00:00']]] as const) {
        const after = () => row('01:00:00', '04:00:00', startsNextDay)
        for (const rows of [[evening(), after()], [after(), evening()]]) {
          const p = plan(rows, { premiumRules })
          expect(starts(p)).toEqual(order)
          expect(p.dates_to_check).toEqual([])
        }
      }
    })

    it('is named when the file has it on the day after the date its hours are on', () => {
      const p = plan([row('00:30:00', '03:30:00', true)], { premiumRules })
      expect(p.dates_to_check).toEqual([
        { employee_id: OMAR, work_date: '2026-11-14', read_as: [{ date: '2026-11-14', start_time: '00:30:00', end_time: '03:30:00' }] },
      ])
    })

    it('is named when the file dates that row and not the others', () => {
      const p = plan([row('08:00:00', '11:00:00'), row('12:00:00', '15:00:00', true)], { premiumRules })
      expect(p.dates_to_check.map((day) => day.read_as.map((shift) => shift.date))).toEqual([['2026-11-14', '2026-11-14']])
    })

    it('is not asked about when no OB or overtime rule goes by it, nor when the rows are in the order of the clock', () => {
      expect(plan([row('20:00:00', '23:00:00'), row('01:00:00', '04:00:00')]).dates_to_check).toEqual([])
      expect(plan([row('01:00:00', '04:00:00'), row('20:00:00', '23:00:00')], { premiumRules }).dates_to_check).toEqual([])
    })
  })

  it('keeps the first start and the last end when there are more rows than a day can hold shifts', () => {
    const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00`
    const rows = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        t({ section: 'time', code: 'ARB', quantity: 0.25, startTime: clock(i * 20), endTime: clock(i * 20 + 15) }),
      )
    expect(plan(rows(24)).worked[0].days[0].shifts).toHaveLength(24)
    expect(plan(rows(25)).worked[0].days).toEqual([
      { work_date: '2026-11-14', hours: 6.25, start_time: '00:00:00', end_time: '08:15:00', notes: '25 pass' },
    ])
  })

  it('keeps the first start and the last end when a row has no times or two rows overlap', () => {
    const untimed = plan([
      t({ section: 'time', code: 'ARB', quantity: 4, startTime: '08:00:00', endTime: '12:00:00' }),
      t({ section: 'time', code: 'ARB', quantity: 2 }),
    ])
    expect(untimed.worked[0].days).toEqual([{ work_date: '2026-11-14', hours: 6, start_time: '08:00:00', end_time: '12:00:00', notes: '2 pass' }])
    const overlapping = plan([
      t({ section: 'time', code: 'ARB', quantity: 4, startTime: '08:00:00', endTime: '12:00:00' }),
      t({ section: 'time', code: 'ARB', quantity: 5, startTime: '11:00:00', endTime: '16:00:00' }),
    ])
    expect(overlapping.worked[0].days).toEqual([{ work_date: '2026-11-14', hours: 9, start_time: '08:00:00', end_time: '16:00:00', notes: '2 pass' }])
  })

  it('leaves out the hours of a monthly-paid employee unless the company\'s own OB or overtime rules read them', () => {
    const rows = [t({ section: 'time', code: 'ARB', quantity: 8, employeeNumber: 'A-101' })]
    expect(plan(rows).worked).toEqual([])
    expect(plan(rows).left_out).toEqual([{ reason: 'monthly_hours', code: 'ARB', employee_number: 'A-101', rows: 1 }])
    expect(plan(rows, { premiumRules: { ob: true, overtime: false } }).worked[0].employee_id).toBe(SARA)
  })

  it('joins consecutive absence days of one type and hours into one range, and counts the days', () => {
    const p = plan([
      t({ section: 'time', code: 'SJK', date: '2026-11-03', quantity: 8 }),
      t({ section: 'time', code: 'SJK', date: '2026-11-04', quantity: 8 }),
      t({ section: 'time', code: 'SJK', date: '2026-11-05', quantity: 4 }),
      t({ section: 'time', code: 'SJK', date: '2026-11-09', quantity: 4 }),
    ])
    expect(p.absence.map((g) => [g.from, g.to, g.hours_per_day])).toEqual([
      ['2026-11-03', '2026-11-04', 8],
      ['2026-11-05', '2026-11-05', 4],
      ['2026-11-09', '2026-11-09', 4],
    ])
    expect(p.totals.absence_days).toBe(4)
  })

  it('takes an absence over several days as a range of weekdays, its extent of a scheduled day', () => {
    const p = plan([
      t({ section: 'time', code: 'FPE', date: null, from: '2026-11-16', to: '2026-11-22', extentPercent: 50, employeeNumber: '117' }),
    ])
    expect(p.absence).toEqual([
      { employee_id: OMAR, absence_type: 'parental', from: '2026-11-16', to: '2026-11-22', hours_per_day: 4, include_weekends: false },
    ])
    expect(p.totals.absence_days).toBe(5)
  })

  it('leaves out an absence over more days than the register takes in one range, without walking it', () => {
    const started = Date.now()
    const p = plan([
      t({ section: 'time', code: 'SJK', date: null, from: '1950-01-01', to: '2090-12-31' }),
      t({ section: 'time', code: 'TJL', date: null, from: '2026-09-01', to: '2026-11-30' }),
    ])
    expect(p.left_out).toEqual([{ reason: 'range_too_long', code: 'SJK', employee_number: '117', rows: 1 }])
    // 91 days, Tuesday 2026-09-01 to Monday 2026-11-30: 13 weeks of weekdays.
    expect(p.absence).toEqual([expect.objectContaining({ absence_type: 'unpaid_leave', from: '2026-09-01', to: '2026-11-30' })])
    expect(p.totals.absence_days).toBe(65)
    expect(Date.now() - started).toBeLessThan(200)
  })

  it('leaves out worked hours over a range of days, and spans the window over the rows used', () => {
    const p = plan([
      t({ section: 'time', code: 'ARB', date: null, from: '2026-11-01', to: '2026-11-30', quantity: 160 }),
      t({ code: 'OB1', quantity: 1, date: '2026-11-02' }),
      t({ code: 'OB2', quantity: 1, date: '2026-11-28' }),
    ])
    expect(p.left_out).toEqual([{ reason: 'range_not_absence', code: 'ARB', employee_number: '117', rows: 1 }])
    expect(p.window).toEqual({ from: '2026-11-02', to: '2026-11-28' })
    expect(p.totals).toEqual({ worked_days: 0, absence_days: 0, pay_inputs: 2 })
  })
})
