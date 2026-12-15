import { describe, expect, it, vi } from 'vitest'
import { closableImportedYears, closeYearsInOrder, latestEndedYearToProve, type ClosableYearInput } from '../closable-imported-years'

function year(id: string, start: string, end: string, extra: Partial<ClosableYearInput> = {}): ClosableYearInput {
  return { id, name: `FY ${start.slice(0, 4)}`, period_start: start, period_end: end, is_closed: false, closed_externally: false, locked_at: null, ...extra }
}

describe('closableImportedYears', () => {
  const today = '2026-09-24'

  it('offers nothing with fewer than two years', () => {
    expect(closableImportedYears([year('a', '2025-01-01', '2025-12-31')], today)).toEqual([])
  })

  it('returns the ended years before the latest ended one, oldest first', () => {
    const periods = [
      year('running', '2026-01-01', '2026-12-31'),
      year('a', '2023-01-01', '2023-12-31'),
      year('latest-ended', '2025-01-01', '2025-12-31'),
      year('b', '2024-01-01', '2024-12-31'),
    ]
    expect(closableImportedYears(periods, today).map((p) => p.id)).toEqual(['a', 'b'])
  })

  it('never offers the year whose bokslut is due, also once the next year is recorded', () => {
    const periods = [
      year('2024', '2024-01-01', '2024-12-31'),
      year('2025', '2025-01-01', '2025-12-31'),
      year('2026', '2026-01-01', '2026-12-31'),
      year('2027', '2027-01-01', '2027-12-31'),
    ]
    expect(closableImportedYears(periods, '2026-12-31').map((p) => p.id)).toEqual(['2024'])
    expect(closableImportedYears(periods, '2027-01-01').map((p) => p.id)).toEqual(['2024', '2025'])
    expect(closableImportedYears(periods, '2027-12-31').map((p) => p.id)).toEqual(['2024', '2025'])
  })

  it('leaves out the latest ended year without a later year too', () => {
    const periods = [year('2025', '2025-01-01', '2025-12-31'), year('2026', '2026-01-01', '2026-12-31')]
    expect(closableImportedYears(periods, '2027-01-15').map((p) => p.id)).toEqual(['2025'])
  })

  it('offers nothing when only one year has ended', () => {
    const periods = [year('2026', '2026-01-01', '2026-12-31'), year('2027', '2027-01-01', '2027-12-31')]
    expect(closableImportedYears(periods, '2027-01-15')).toEqual([])
  })

  it('reads a brutet räkenskapsår by its own last day', () => {
    const periods = [
      year('23/24', '2023-07-01', '2024-06-30'),
      year('24/25', '2024-07-01', '2025-06-30'),
      year('25/26', '2025-07-01', '2026-06-30'),
      year('26/27', '2026-07-01', '2027-06-30'),
    ]
    expect(closableImportedYears(periods, '2026-06-30').map((p) => p.id)).toEqual(['23/24'])
    expect(closableImportedYears(periods, '2026-07-01').map((p) => p.id)).toEqual(['23/24', '24/25'])
  })

  it('still offers an older open year when the latest ended one is already closed', () => {
    const periods = [
      year('2024', '2024-01-01', '2024-12-31'),
      year('2025', '2025-01-01', '2025-12-31', { is_closed: true }),
      year('2026', '2026-01-01', '2026-12-31'),
    ]
    expect(closableImportedYears(periods, today).map((p) => p.id)).toEqual(['2024'])
  })

  it('skips years that are closed, klarmarkerade, locked, or not yet ended', () => {
    const periods = [
      year('closed', '2021-01-01', '2021-12-31', { is_closed: true }),
      year('ext', '2022-01-01', '2022-12-31', { closed_externally: true }),
      year('locked', '2023-01-01', '2023-12-31', { locked_at: '2024-02-01T00:00:00Z' }),
      year('open', '2024-01-01', '2024-12-31'),
      year('latest-ended', '2025-01-01', '2025-06-30'),
      year('broken', '2025-07-01', '2026-10-31'),
      year('later', '2026-11-01', '2027-10-31'),
    ]
    expect(closableImportedYears(periods, today).map((p) => p.id)).toEqual(['open'])
  })
})

describe('latestEndedYearToProve', () => {
  const y2025 = year('2025', '2025-01-01', '2025-12-31')
  const y2026 = year('2026', '2026-01-01', '2026-12-31')
  const y2027 = year('2027', '2027-01-01', '2027-12-31')

  it('is the latest ended year once a later year is recorded', () => {
    expect(latestEndedYearToProve([y2026, y2025], '2026-09-24')?.id).toBe('2025')
    expect(latestEndedYearToProve([y2025, y2026, y2027], '2027-01-01')?.id).toBe('2026')
  })

  it('is null without a later year, and when that year is closed, klarmarkerat or locked', () => {
    expect(latestEndedYearToProve([y2025, y2026], '2027-01-15')).toBeNull()
    expect(latestEndedYearToProve([], '2027-01-15')).toBeNull()
    for (const done of [{ is_closed: true }, { closed_externally: true }, { locked_at: '2026-02-01T00:00:00Z' }]) {
      expect(latestEndedYearToProve([{ ...y2025, ...done }, y2026], '2026-09-24')).toBeNull()
    }
  })
})

describe('closeYearsInOrder', () => {
  it('closes every year in the given order', async () => {
    const calls: string[] = []
    const closeOne = vi.fn(async (id: string) => {
      calls.push(id)
      return null
    })
    const result = await closeYearsInOrder([{ id: 'a', name: 'FY 2023' }, { id: 'b', name: 'FY 2024' }], closeOne)
    expect(calls).toEqual(['a', 'b'])
    expect(result).toEqual({ closed: ['FY 2023', 'FY 2024'], failed: null })
  })

  it('stops at the first refusal so no later year closes', async () => {
    const closeOne = vi.fn(async (id: string) => (id === 'b' ? 'obokförda transaktioner' : null))
    const result = await closeYearsInOrder(
      [{ id: 'a', name: 'FY 2023' }, { id: 'b', name: 'FY 2024' }, { id: 'c', name: 'FY 2025' }],
      closeOne,
    )
    expect(closeOne).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ closed: ['FY 2023'], failed: { name: 'FY 2024', message: 'obokförda transaktioner' } })
  })

  it('treats a thrown error as a refusal', async () => {
    const result = await closeYearsInOrder([{ id: 'a', name: 'FY 2023' }], async () => {
      throw new Error('network')
    })
    expect(result).toEqual({ closed: [], failed: { name: 'FY 2023', message: 'network' } })
  })
})
