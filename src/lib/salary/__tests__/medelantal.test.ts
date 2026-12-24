import { describe, it, expect } from 'vitest'
import { computeMedelantalAnstallda, hadEmployeeInPeriod, medelantalOfYear, type RegisteredPerson, type YearPay } from '../medelantal'

describe('medelantalOfYear', () => {
  const year = (override: number | null | undefined, register: RegisteredPerson[], pay: YearPay) =>
    medelantalOfYear({ override, register, periodStart: '2025-07-01', periodEnd: '2026-06-30', pay })
  const employed = (employment_start: string, employment_type = 'employee') => [
    { employment_start, employment_end: null, employment_degree: 100, employment_type },
  ]
  // An owner registered in Löner from 2026-01-01 in a July-June year:
  // 181 / 365 = 0.496 rounds to 0.
  const halfYearOwner = employed('2026-01-01')

  it('falls back to the FTE average when no figure is typed', () => {
    expect(year(null, halfYearOwner, 'salary_runs')).toEqual({ figure: 0, employed: true })
    expect(year(undefined, employed('2020-01-01'), 'salary_runs')).toEqual({ figure: 1, employed: true })
  })

  it('lets a typed figure replace the FTE average', () => {
    expect(year(1, halfYearOwner, 'salary_runs').figure).toBe(1)
    expect(year(3, [], 'none').figure).toBe(3)
  })

  it('treats a typed 0 as a figure, not as "unset"', () => {
    expect(year(0, employed('2020-01-01'), 'salary_runs')).toEqual({ figure: 0, employed: true })
    expect(year(0, [], 'unexplained')).toEqual({ figure: 0, employed: true })
  })

  it('ignores a negative or non-finite typed figure', () => {
    expect(year(-1, employed('2020-01-01'), 'salary_runs').figure).toBe(1)
    expect(year(Number.NaN, employed('2020-01-01'), 'salary_runs').figure).toBe(1)
  })

  it('is not known when the year paid outside the salary runs, whoever the register has', () => {
    expect(year(null, employed('2020-01-01'), 'unexplained')).toEqual({ figure: null, employed: true })
    expect(year(null, [], 'unexplained')).toEqual({ figure: null, employed: true })
    expect(year(2, employed('2020-01-01'), 'unexplained').figure).toBe(2)
  })

  it('is not known when the runs paid somebody and the register has nobody in the year', () => {
    expect(year(null, employed('2026-07-01'), 'salary_runs')).toEqual({ figure: null, employed: true })
  })

  it('counts who is registered in a year that paid nobody: an owner without a salary', () => {
    expect(year(null, employed('2020-01-01', 'company_owner'), 'none')).toEqual({ figure: 1, employed: true })
    expect(year(null, [], 'none')).toEqual({ figure: 0, employed: false })
  })

  it('is not known beside a board member, who may work in the company or not', () => {
    const [boardMember] = employed('2020-01-01', 'board_member')
    for (const pay of ['none', 'salary_runs'] as const) {
      expect(year(null, [boardMember], pay)).toEqual({ figure: null, employed: true })
      expect(year(null, [boardMember, ...employed('2020-01-01')], pay).figure).toBeNull()
    }
    expect(year(0, [boardMember], 'none')).toEqual({ figure: 0, employed: true })
    // One who left before the year says nothing of it.
    const before = { ...boardMember, employment_end: '2025-06-30' }
    expect(year(null, [before], 'none')).toEqual({ figure: 0, employed: false })
    expect(year(null, [before, ...employed('2020-01-01')], 'salary_runs').figure).toBe(1)
  })
})

describe('computeMedelantalAnstallda', () => {
  const START = '2025-01-01'
  const END = '2025-12-31'

  it('returns 0 for empty list', () => {
    expect(computeMedelantalAnstallda([], START, END)).toBe(0)
  })

  it('counts a full-year, full-time employee as 1', () => {
    expect(
      computeMedelantalAnstallda(
        [{ employment_start: '2024-01-01', employment_end: null, employment_degree: 100 }],
        START,
        END,
      ),
    ).toBe(1)
  })

  it('counts a half-year hire (Jul 1) as 0.5 → rounds to 1', () => {
    // 184 / 365 ≈ 0.504 → rounds to 1
    expect(
      computeMedelantalAnstallda(
        [{ employment_start: '2025-07-01', employment_end: null, employment_degree: 100 }],
        START,
        END,
      ),
    ).toBe(1)
  })

  it('counts a 50% full-year employee as 0.5 → rounds to 1', () => {
    // 365 * 0.5 / 365 = 0.5 → Math.round(0.5) = 1 in JS (banker's round of .5 goes up via Math.round)
    expect(
      computeMedelantalAnstallda(
        [{ employment_start: '2024-01-01', employment_end: null, employment_degree: 50 }],
        START,
        END,
      ),
    ).toBe(1)
  })

  it('counts a terminated employee correctly', () => {
    // Mar 1 - Aug 31 = 184 days, 100% → 184/365 = 0.504 → 1
    expect(
      computeMedelantalAnstallda(
        [
          {
            employment_start: '2025-03-01',
            employment_end: '2025-08-31',
            employment_degree: 100,
          },
        ],
        START,
        END,
      ),
    ).toBe(1)
  })

  it('weights by employment_degree on a partial year', () => {
    // Mar 1 - Aug 31 (184 days) at 80% → 147.2/365 ≈ 0.403 → 0
    expect(
      computeMedelantalAnstallda(
        [
          {
            employment_start: '2025-03-01',
            employment_end: '2025-08-31',
            employment_degree: 80,
          },
        ],
        START,
        END,
      ),
    ).toBe(0)
  })

  it('sums across multiple employees', () => {
    // Two full-time employees all year + one half-year hire ≈ 2.5 → 3
    expect(
      computeMedelantalAnstallda(
        [
          { employment_start: '2024-01-01', employment_end: null, employment_degree: 100 },
          { employment_start: '2024-01-01', employment_end: null, employment_degree: 100 },
          { employment_start: '2025-07-01', employment_end: null, employment_degree: 100 },
        ],
        START,
        END,
      ),
    ).toBe(3)
  })

  it('clamps employment_degree to 0..100', () => {
    expect(
      computeMedelantalAnstallda(
        [
          { employment_start: '2024-01-01', employment_end: null, employment_degree: 200 },
        ],
        START,
        END,
      ),
    ).toBe(1)
  })

  it('ignores employees terminated before period start', () => {
    expect(
      computeMedelantalAnstallda(
        [
          {
            employment_start: '2024-01-01',
            employment_end: '2024-12-31',
            employment_degree: 100,
          },
        ],
        START,
        END,
      ),
    ).toBe(0)
  })

  it('ignores employees hired after period end', () => {
    expect(
      computeMedelantalAnstallda(
        [
          { employment_start: '2026-01-01', employment_end: null, employment_degree: 100 },
        ],
        START,
        END,
      ),
    ).toBe(0)
  })

  it('handles a brutet räkenskapsår (Jul 1 - Jun 30)', () => {
    expect(
      computeMedelantalAnstallda(
        [
          { employment_start: '2024-01-01', employment_end: null, employment_degree: 100 },
        ],
        '2025-07-01',
        '2026-06-30',
      ),
    ).toBe(1)
  })

  it('returns 0 for period with zero length', () => {
    expect(
      computeMedelantalAnstallda(
        [{ employment_start: '2024-01-01', employment_end: null, employment_degree: 100 }],
        '2025-01-01',
        '2024-12-31', // reversed
      ),
    ).toBe(0)
  })
})

describe('hadEmployeeInPeriod', () => {
  const employed = (employment_start: string, employment_end: string | null) => ({ employment_start, employment_end })

  it('counts anyone employed on some day of the period, however little', () => {
    expect(hadEmployeeInPeriod([employed('2024-03-01', null)], '2025-01-01', '2025-12-31')).toBe(true)
    expect(hadEmployeeInPeriod([employed('2025-12-31', null)], '2025-01-01', '2025-12-31')).toBe(true)
    expect(hadEmployeeInPeriod([employed('2024-03-01', '2025-01-01')], '2025-01-01', '2025-12-31')).toBe(true)
  })

  it('leaves out who left before the period or came after it', () => {
    expect(hadEmployeeInPeriod([], '2025-01-01', '2025-12-31')).toBe(false)
    expect(hadEmployeeInPeriod([employed('2024-03-01', '2024-12-31')], '2025-01-01', '2025-12-31')).toBe(false)
    expect(hadEmployeeInPeriod([employed('2026-01-01', null)], '2025-01-01', '2025-12-31')).toBe(false)
    // An end date before the start date holds no day.
    expect(hadEmployeeInPeriod([employed('2025-12-01', '2025-01-01')], '2025-01-01', '2025-12-31')).toBe(false)
  })
})
