import { describe, it, expect } from 'vitest'
import { computeMedelantalAnstallda, hadEmployeeInPeriod, medelantalOfYear, type EmployeePeriodInput } from '../medelantal'

describe('medelantalOfYear', () => {
  const year = (
    override: number | null | undefined,
    employees: EmployeePeriodInput[],
    { salaries = 0, periodStart = '2025-07-01', periodEnd = '2026-06-30' } = {},
  ) => medelantalOfYear({ override, employees, periodStart, periodEnd, salaries })
  const employed = (employment_start: string, employment_degree = 100) => [{ employment_start, employment_end: null, employment_degree }]
  // An owner registered in Löner from 2026-01-01 in a July-June year:
  // 181 / 365 = 0.496 rounds to 0 although salary was drawn all year.
  const halfYearOwner = employed('2026-01-01')

  it('falls back to the FTE average when no figure is typed', () => {
    expect(year(null, halfYearOwner)).toEqual({ figure: 0, employed: true })
    expect(year(undefined, halfYearOwner)).toEqual({ figure: 0, employed: true })
    expect(year(null, employed('2020-01-01'), { salaries: 480_000 })).toEqual({ figure: 1, employed: true })
  })

  it('lets a typed figure replace the FTE average', () => {
    expect(year(1, halfYearOwner).figure).toBe(1)
    expect(year(3, []).figure).toBe(3)
  })

  it('treats a typed 0 as a figure, not as "unset"', () => {
    expect(year(0, employed('2020-01-01'))).toEqual({ figure: 0, employed: true })
    expect(year(0, [], { salaries: 480_000 })).toEqual({ figure: 0, employed: true })
  })

  it('ignores a negative or non-finite typed figure', () => {
    expect(year(-1, employed('2020-01-01')).figure).toBe(1)
    expect(year(Number.NaN, employed('2020-01-01')).figure).toBe(1)
  })

  it('is not known when the year paid salaries and nobody in the register was employed in it', () => {
    expect(year(null, [], { salaries: 480_000 })).toEqual({ figure: null, employed: true })
    expect(year(null, employed('2026-07-01'), { salaries: 480_000 })).toEqual({ figure: null, employed: true })
  })

  it('is 0, with nobody employed, for a year without salaries and employees', () => {
    expect(year(null, [])).toEqual({ figure: 0, employed: false })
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
