import { describe, it, expect } from 'vitest'
import {
  appFiscalChoiceSource,
  closableFiscalPeriods,
  closedFiscalPeriods,
  currentYearNotRecorded,
  effectiveFiscalScope,
  emptyYearOffer,
  prepareFiscalPeriods,
  resolveAppFiscalChoice,
  resolveInitialFiscalScope,
  storedAppFiscalChoice,
  yearEndPeriodToOpen,
} from '../fiscal-scope'
import { ALL_YEARS_VALUE } from '@/components/common/fiscal-year-storage'
import type { FiscalPeriod } from '@/types'

const period = (id: string, start: string, end: string) =>
  ({ id, name: id, period_start: start, period_end: end }) as unknown as FiscalPeriod

const p2024 = period('p2024', '2024-01-01', '2024-12-31')
const p2025 = period('p2025', '2025-01-01', '2025-12-31')
const p2026 = period('p2026', '2026-01-01', '2026-12-31')
const p2027 = period('p2027', '2027-01-01', '2027-12-31')
const TODAY = '2026-08-26'

describe('prepareFiscalPeriods', () => {
  it('sorts newest first and can hide periods that have not started', () => {
    const all = prepareFiscalPeriods([p2024, p2027, p2026, p2025], false, TODAY)
    expect(all.map((p) => p.id)).toEqual(['p2027', 'p2026', 'p2025', 'p2024'])
    const started = prepareFiscalPeriods([p2024, p2027, p2026, p2025], true, TODAY)
    expect(started.map((p) => p.id)).toEqual(['p2026', 'p2025', 'p2024'])
  })

  it('does not mutate the input', () => {
    const input = [p2024, p2026]
    prepareFiscalPeriods(input, false, TODAY)
    expect(input.map((p) => p.id)).toEqual(['p2024', 'p2026'])
  })
})

describe('resolveInitialFiscalScope', () => {
  const periods = prepareFiscalPeriods([p2024, p2025, p2026], false, TODAY)

  it('restores a persisted period that still exists', () => {
    expect(resolveInitialFiscalScope(periods, 'p2025', { includeAllOption: true })).toEqual({
      periodId: 'p2025',
      period: p2025,
    })
  })

  it('ignores a stale persisted id and falls back per the surface', () => {
    expect(resolveInitialFiscalScope(periods, 'gone', { includeAllOption: true })).toBeNull()
    expect(resolveInitialFiscalScope(periods, 'gone', { includeAllOption: false })).toEqual({
      periodId: 'p2026',
      period: p2026,
    })
  })

  it('honours an explicit "all years" only where the surface allows it', () => {
    expect(resolveInitialFiscalScope(periods, ALL_YEARS_VALUE, { includeAllOption: true })).toEqual({
      periodId: null,
      period: null,
    })
    expect(resolveInitialFiscalScope(periods, ALL_YEARS_VALUE, { includeAllOption: false })).toEqual({
      periodId: 'p2026',
      period: p2026,
    })
  })

  it('with nothing stored: all-years surfaces stay unfiltered, others pick the newest', () => {
    expect(resolveInitialFiscalScope(periods, null, { includeAllOption: true })).toBeNull()
    expect(resolveInitialFiscalScope(periods, null, { includeAllOption: false })).toEqual({
      periodId: 'p2026',
      period: p2026,
    })
  })

  it('preferLatestEnded opens on the most recently ended period and ignores the stored choice', () => {
    expect(
      resolveInitialFiscalScope(periods, 'p2024', { includeAllOption: false, preferLatestEnded: true, today: TODAY }),
    ).toEqual({ periodId: 'p2025', period: p2025 })
  })

  it('preferLatestEnded falls back to the newest period when none has ended', () => {
    const onlyCurrent = prepareFiscalPeriods([p2026], false, TODAY)
    expect(
      resolveInitialFiscalScope(onlyCurrent, null, { includeAllOption: false, preferLatestEnded: true, today: TODAY }),
    ).toEqual({ periodId: 'p2026', period: p2026 })
  })

  it('returns null for an empty list on every path', () => {
    expect(resolveInitialFiscalScope([], null, { includeAllOption: false })).toBeNull()
    expect(resolveInitialFiscalScope([], ALL_YEARS_VALUE, { includeAllOption: false })).toBeNull()
    expect(resolveInitialFiscalScope([], 'x', { includeAllOption: false, preferLatestEnded: true })).toBeNull()
    expect(resolveInitialFiscalScope([], ALL_YEARS_VALUE, { includeAllOption: true })).toEqual({
      periodId: null,
      period: null,
    })
  })
})

describe('resolveAppFiscalChoice (the sidebar year)', () => {
  const newestFirst = [p2027, p2026, p2025, p2024]

  it('opens on the newest started year when nothing is stored', () => {
    expect(resolveAppFiscalChoice(newestFirst, null, TODAY)).toBe('p2026')
  })

  it('keeps a stored year and a stored "all years"', () => {
    expect(resolveAppFiscalChoice(newestFirst, 'p2024', TODAY)).toBe('p2024')
    expect(resolveAppFiscalChoice(newestFirst, ALL_YEARS_VALUE, TODAY)).toBeNull()
  })

  it('drops a stored year that no longer exists', () => {
    expect(resolveAppFiscalChoice(newestFirst, 'gone', TODAY)).toBe('p2026')
  })

  it('opens on the only period even when it starts later', () => {
    expect(resolveAppFiscalChoice([p2027], null, TODAY)).toBe('p2027')
    expect(resolveAppFiscalChoice([], null, TODAY)).toBeNull()
  })
})

describe('currentYearNotRecorded (a booking may open a year this browser has not read)', () => {
  it('holds from the day after the latest year ends until its follower is recorded', () => {
    expect(currentYearNotRecorded([p2025, p2026], '2026-12-31')).toBe(false)
    expect(currentYearNotRecorded([p2025, p2026], '2027-01-01')).toBe(true)
    expect(currentYearNotRecorded([p2025, p2026, p2027], '2027-01-01')).toBe(false)
  })

  it('follows a broken year, a gap and a company with no year at all', () => {
    const broken = period('p2526', '2025-09-01', '2026-08-31')
    expect(currentYearNotRecorded([broken], '2026-08-31')).toBe(false)
    expect(currentYearNotRecorded([broken], '2026-09-01')).toBe(true)
    expect(currentYearNotRecorded([p2024, p2027], '2026-06-01')).toBe(true)
    expect(currentYearNotRecorded([], '2026-06-01')).toBe(true)
  })
})

describe('storedAppFiscalChoice (what a sidebar pick persists)', () => {
  const newestFirst = [p2027, p2026, p2025, p2024]

  it('stores nothing for the current year, so the default follows the calendar', () => {
    expect(storedAppFiscalChoice(newestFirst, 'p2026', TODAY)).toBeNull()
    // The same pick a year later is no longer the current year's; nothing
    // stored means the app opens on the new one.
    expect(resolveAppFiscalChoice(newestFirst, storedAppFiscalChoice(newestFirst, 'p2026', TODAY), '2027-02-01')).toBe('p2027')
  })

  it('stores another year and "all years"', () => {
    expect(storedAppFiscalChoice(newestFirst, 'p2024', TODAY)).toBe('p2024')
    expect(storedAppFiscalChoice(newestFirst, 'p2027', TODAY)).toBe('p2027')
    expect(storedAppFiscalChoice(newestFirst, null, TODAY)).toBe(ALL_YEARS_VALUE)
  })
})

describe('appFiscalChoiceSource (a followed year over the stored pick)', () => {
  const newestFirst = [p2027, p2026, p2025, p2024]

  it('reads the stored pick when nothing is followed', () => {
    expect(appFiscalChoiceSource('p2024', undefined)).toBe('p2024')
    expect(appFiscalChoiceSource(null, undefined)).toBeNull()
  })

  it('lets a deep link\'s year win for the visit without touching the stored pick', () => {
    expect(appFiscalChoiceSource(null, { periodId: 'p2025' })).toBe('p2025')
    expect(appFiscalChoiceSource('p2024', { periodId: null })).toBe(ALL_YEARS_VALUE)
    expect(resolveAppFiscalChoice(newestFirst, appFiscalChoiceSource(null, { periodId: 'p2025' }), TODAY)).toBe('p2025')
    // The next visit has nothing followed: the current year again.
    expect(resolveAppFiscalChoice(newestFirst, appFiscalChoiceSource(null, undefined), TODAY)).toBe('p2026')
  })
})

describe('emptyYearOffer (an empty list scoped to a year)', () => {
  const newestFirst = [p2027, p2026, p2025, p2024]

  it('names an older year and offers the current one', () => {
    expect(emptyYearOffer(newestFirst, 'p2025', TODAY)).toEqual({ shown: p2025, current: p2026 })
  })

  it('offers no other year when the list already shows the current one', () => {
    expect(emptyYearOffer(newestFirst, 'p2026', TODAY)).toEqual({ shown: p2026, current: null })
  })

  it('offers the current year from a year that has not started', () => {
    expect(emptyYearOffer(newestFirst, 'p2027', TODAY)).toEqual({ shown: p2027, current: p2026 })
  })

  it('has nothing to name when the list shows every year or an unknown one', () => {
    expect(emptyYearOffer(newestFirst, null, TODAY)).toBeNull()
    expect(emptyYearOffer(newestFirst, 'gone', TODAY)).toBeNull()
  })
})

describe('effectiveFiscalScope (what a page uses)', () => {
  const newestFirst = [p2027, p2026, p2025, p2024]

  it('passes the choice through where it fits', () => {
    expect(effectiveFiscalScope(newestFirst, 'p2025', { today: TODAY }).periodId).toBe('p2025')
    expect(effectiveFiscalScope(newestFirst, null, { today: TODAY })).toEqual({ periodId: null, period: null })
  })

  it('gives a one-year surface the current year for "all years"', () => {
    expect(effectiveFiscalScope(newestFirst, null, { allowAll: false, today: TODAY }).periodId).toBe('p2026')
  })

  it('gives a started-only surface the current year for a future pick', () => {
    expect(effectiveFiscalScope(newestFirst, 'p2027', { hideFuture: true, today: TODAY }).periodId).toBe('p2026')
    expect(effectiveFiscalScope(newestFirst, 'p2027', { today: TODAY }).periodId).toBe('p2027')
  })

  it('falls back to the current year for an unknown id, and to nothing without periods', () => {
    expect(effectiveFiscalScope(newestFirst, 'gone', { today: TODAY }).periodId).toBe('p2026')
    expect(effectiveFiscalScope([], 'gone', { allowAll: false, today: TODAY })).toEqual({ periodId: null, period: null })
  })
})

describe('closableFiscalPeriods (what a year-end flow may close)', () => {
  it('keeps ended years that are not closed and have no closing entry, oldest first', () => {
    const closed = { ...period('c', '2023-01-01', '2023-12-31'), is_closed: true }
    const withEntry = { ...period('e', '2022-01-01', '2022-12-31'), closing_entry_id: 'je-1' }
    const result = closableFiscalPeriods([p2025, p2024, closed, withEntry, p2026], '2026-06-15')
    expect(result.map((p) => p.id)).toEqual([p2024.id, p2025.id])
  })

  it('keeps a year open on its last day, and closable the day after (hasEnded)', () => {
    expect(closableFiscalPeriods([p2025], p2025.period_end)).toEqual([])
    expect(closableFiscalPeriods([p2025], '2026-01-01').map((p) => p.id)).toEqual([p2025.id])
  })
})

describe('yearEndPeriodToOpen (the year the Bokslut page opens on)', () => {
  it('is the latest ended year still open, not the oldest', () => {
    expect(yearEndPeriodToOpen([p2024, p2025, p2026, p2027], '2027-01-01')?.id).toBe(p2026.id)
    expect(yearEndPeriodToOpen([p2024, p2025, p2026, p2027], '2026-12-31')?.id).toBe(p2025.id)
  })

  it('falls back to an older open year once the latest ended one is closed', () => {
    expect(yearEndPeriodToOpen([p2024, { ...p2025, is_closed: true }, p2026], TODAY)?.id).toBe(p2024.id)
  })

  it('is null when nothing can be closed', () => {
    expect(yearEndPeriodToOpen([p2026], TODAY)).toBeNull()
    expect(yearEndPeriodToOpen([], TODAY)).toBeNull()
  })
})

describe('closedFiscalPeriods (the years whose bokslut is done)', () => {
  const closed = { ...period('c', '2023-01-01', '2023-12-31'), is_closed: true, closing_entry_id: 'je-c' }
  const marked = { ...period('m', '2021-01-01', '2021-12-31'), is_closed: true, closing_entry_id: null }
  const withEntry = { ...period('e', '2022-01-01', '2022-12-31'), is_closed: false, closing_entry_id: 'je-e' }
  const open = { ...p2025, is_closed: false, closing_entry_id: null }

  it('keeps closed years, klarmarkerade ones and ones holding a closing entry, newest first', () => {
    expect(closedFiscalPeriods([marked, open, closed, withEntry]).map((p) => p.id)).toEqual(['c', 'e', 'm'])
  })

  it('is what closableFiscalPeriods leaves out of the ended years for being done', () => {
    const all = [marked, open, closed, withEntry]
    const closable = closableFiscalPeriods(all, '2026-06-15').map((p) => p.id)
    const done = closedFiscalPeriods(all).map((p) => p.id)
    expect(closable).toEqual([open.id])
    expect(done.filter((id) => closable.includes(id))).toEqual([])
    expect([...closable, ...done].sort()).toEqual(all.map((p) => p.id).sort())
  })

  it('does not mutate the input', () => {
    const input = [marked, closed]
    closedFiscalPeriods(input)
    expect(input.map((p) => p.id)).toEqual(['m', 'c'])
  })
})
