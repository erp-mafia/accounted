import { describe, expect, it } from 'vitest'
import { withoutTime, workedActivity, workedDays, type WorkedRecord } from '../worked'

const ALFA = '8fd5b1f4-0000-4000-8000-000000000001'
const BETA = '8fd5b1f4-0000-4000-8000-000000000002'
const NAMES = new Map([
  [ALFA, 'Alfa AB'],
  [BETA, 'Beta AB'],
])
const record = (kind: WorkedRecord['kind'], at: string, company_id = ALFA): WorkedRecord => ({ company_id, kind, at })

describe('workedDays', () => {
  it('gathers a client and day into one row, with its first and last record and what was done', () => {
    const days = workedDays(
      [
        record('vouchers', '2026-12-17T10:35:00Z'),
        record('vouchers', '2026-12-17T09:40:00Z'),
        record('payroll', '2026-12-17T10:00:00Z'),
        record('payroll', '2026-12-17T10:05:00Z'),
        record('reconciliations', '2026-12-17T09:50:00Z'),
      ],
      NAMES,
    )
    expect(days).toEqual([
      {
        company_id: ALFA,
        client_name: 'Alfa AB',
        date: '2026-12-17',
        first_at: '2026-12-17T09:40:00.000Z',
        last_at: '2026-12-17T10:35:00.000Z',
        // Payroll is said, not counted: approving and booking one run is two records.
        work: [
          { kind: 'payroll', count: null },
          { kind: 'vouchers', count: 2 },
          { kind: 'reconciliations', count: 1 },
        ],
      },
    ])
  })

  it('puts a record on its Swedish calendar day, in winter and in summer', () => {
    const dates = (at: string) => workedDays([record('vouchers', at)], NAMES).map((day) => day.date)
    expect(dates('2026-12-16T22:59:00Z')).toEqual(['2026-12-16'])
    expect(dates('2026-12-16T23:00:00Z')).toEqual(['2026-12-17'])
    expect(dates('2026-07-01T22:00:00Z')).toEqual(['2026-07-02'])
  })

  it('compares instants, however the database writes them', () => {
    const [day] = workedDays([record('vouchers', '2026-12-17T10:00:00+00:00'), record('vouchers', '2026-12-17T10:30:00+01:00')], NAMES)
    expect([day!.first_at, day!.last_at]).toEqual(['2026-12-17T09:30:00.000Z', '2026-12-17T10:00:00.000Z'])
  })

  it('lists the newest day first, then the clients by name, and leaves out a client it has no name for', () => {
    const days = workedDays(
      [
        record('vouchers', '2026-12-15T10:00:00Z', BETA),
        record('vouchers', '2026-12-16T10:00:00Z', BETA),
        record('vouchers', '2026-12-16T11:00:00Z', ALFA),
        record('vouchers', '2026-12-16T12:00:00Z', '8fd5b1f4-0000-4000-8000-000000000009'),
      ],
      NAMES,
    )
    expect(days.map((day) => [day.date, day.client_name])).toEqual([
      ['2026-12-16', 'Alfa AB'],
      ['2026-12-16', 'Beta AB'],
      ['2026-12-15', 'Beta AB'],
    ])
  })
})

describe('withoutTime', () => {
  const days = workedDays([record('vouchers', '2026-12-16T10:00:00Z'), record('vouchers', '2026-12-17T10:00:00Z'), record('vouchers', '2026-12-17T10:00:00Z', BETA)], NAMES)

  it('takes away a day with any hours on the client, and no other', () => {
    const left = withoutTime(days, [
      { company_id: ALFA, worked_on: '2026-12-17' },
      { company_id: null, worked_on: '2026-12-16' },
    ])
    expect(left.map((day) => [day.date, day.client_name])).toEqual([
      ['2026-12-17', 'Beta AB'],
      ['2026-12-16', 'Alfa AB'],
    ])
  })
})

describe('workedActivity', () => {
  const day = (...kinds: Array<WorkedRecord['kind']>) => ({ work: kinds.map((kind) => ({ kind, count: null })) })

  it('is the bokslut, payroll or VAT of the day, else the bookkeeping, and says what it leaves out', () => {
    const read = (...kinds: Array<WorkedRecord['kind']>) => {
      const { activity, besides } = workedActivity(day(...kinds), 'sv')
      return [activity, besides.map((work) => work.kind)]
    }
    expect(read('vouchers', 'reconciliations')).toEqual(['Löpande bokföring', ['vouchers', 'reconciliations']])
    expect(read('vat', 'vouchers')).toEqual(['Moms', ['vouchers']])
    expect(read('payroll', 'vat', 'vouchers')).toEqual(['Lön', ['vat', 'vouchers']])
    expect(read('year_end', 'payroll')).toEqual(['Bokslut', ['payroll']])
    expect(workedActivity(day('invoice_approvals'), 'en').activity).toBe('Bookkeeping')
  })
})
