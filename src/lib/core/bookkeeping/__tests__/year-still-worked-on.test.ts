import { beforeEach, describe, expect, it, vi } from 'vitest'

const clock = vi.hoisted(() => ({ today: '' }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => clock.today,
}))

import { createRowsMockSupabase } from '@/tests/helpers'
import { isYearStillWorkedOn } from '../year-still-worked-on'

const YEAR = { start: '2025-01-01', end: '2025-12-31' }
/** The company's own year, as fiscal_periods holds it: open unless told otherwise. */
const period = (over: Record<string, unknown> = {}) =>
  ({ id: 'p-2025', company_id: 'c-1', period_start: YEAR.start, period_end: YEAR.end, is_closed: false, locked_at: null, ...over })
const version = (status: string, fiscal_period_id = 'p-2025') => ({ id: `v-${status}`, company_id: 'c-1', fiscal_period_id, status })
/** companies.tic_snapshot->financialReports, under the name it is read by. */
const company = (reports: unknown = null) => ({ id: 'c-1', reports })

function asked(rows: { periods?: object[]; versions?: object[]; reports?: unknown; lockedThrough?: string } = {}, year = YEAR) {
  const mock = createRowsMockSupabase({
    fiscal_periods: (rows.periods ?? [period()]) as never[], annual_report_versions: (rows.versions ?? []) as never[],
    companies: [company(rows.reports)],
    company_settings: [{ company_id: 'c-1', bookkeeping_locked_through: rows.lockedThrough ?? null }],
  })
  return { ...mock, answer: () => isYearStillWorkedOn(mock.supabase as never, 'c-1', year) }
}

beforeEach(() => { clock.today = '2026-01-20' })

describe('isYearStillWorkedOn', () => {
  // Its last month may be booked for 50 days: 19 February is the last of them.
  it.each([
    ['2025-01-01', true], ['2025-12-31', true], ['2026-01-01', true], ['2026-02-19', true],
    ['2026-02-20', false], ['2026-06-30', false], ['2040-01-01', false],
  ])('on %s a year that ended on 2025-12-31, open here and with no annual report: %s', async (today, worked) => {
    clock.today = today
    expect(await asked().answer()).toBe(worked)
  })

  it('is judged on the file\'s dates when the company does not have the year yet', async () => {
    expect(await asked({ periods: [] }).answer()).toBe(true)
    // A year finished long ago in another program: open here the moment its import has made it.
    const old = { start: '2010-01-01', end: '2010-12-31' }
    expect(await asked({ periods: [] }, old).answer()).toBe(false)
    expect(await asked({ periods: [period({ id: 'p-2010', period_start: old.start, period_end: old.end })] }, old).answer()).toBe(false)
  })

  it('is the company\'s own year when that is longer than the file\'s', async () => {
    clock.today = '2026-06-30'
    expect(await asked({ periods: [period({ period_end: '2026-06-30' })] }).answer()).toBe(true)
    expect(await asked({ periods: [period({ period_end: '2026-05-31' })] }).answer()).toBe(true)
    expect(await asked({ periods: [period({ period_end: '2026-03-31' })] }).answer()).toBe(false)
  })

  it.each([
    ['closed', { is_closed: true }],
    ['locked', { locked_at: '2026-01-10T08:00:00Z' }],
  ])('has ended and is %s: finished', async (_what, over) => {
    expect(await asked({ periods: [period(over)] }).answer()).toBe(false)
  })

  it.each([
    ['2025-12-31', false], ['2026-01-15', false],
    // The rest of the year is still open.
    ['2025-12-30', true], ['2025-09-30', true],
  ])('has ended, and the company\'s books are locked through %s: %s', async (lockedThrough, worked) => {
    expect(await asked({ lockedThrough }).answer()).toBe(worked)
    // A year the company does not have yet cannot be written in behind that date either.
    expect(await asked({ lockedThrough, periods: [] }).answer()).toBe(worked)
  })

  it('that is still going on is worked on: a lock on it says so itself', async () => {
    clock.today = '2025-11-30'
    expect(await asked({ periods: [period({ locked_at: '2025-11-01T08:00:00Z' })] }).answer()).toBe(true)
    expect(await asked({ lockedThrough: '2025-12-31' }).answer()).toBe(true)
  })

  it.each([
    ['draft', true], ['superseded', true], ['ready_for_signature', false], ['signed', false], ['filed', false], ['registered', false],
  ])('has an annual report here that is %s: %s', async (status, worked) => {
    expect(await asked({ versions: [version(status)] }).answer()).toBe(worked)
    expect(await asked({ versions: [version(status, 'p-2024')] }).answer()).toBe(true)
  })

  it.each([
    ['the year\'s own', { periodEnd: '2025-12-31', isInterimReport: false }, false],
    ['one that does not say whether it is interim', { periodEnd: '2025-12-31' }, false],
    ['a later year\'s', { periodEnd: '2026-12-31', isInterimReport: false }, false],
    ['the year before\'s', { periodEnd: '2024-12-31', isInterimReport: false }, true],
    ['an interim report', { periodEnd: '2025-06-30', isInterimReport: true }, true],
    ['one without a date', { periodEnd: null, isInterimReport: false }, true],
  ])('has an annual report registered at Bolagsverket, %s', async (_what, report, worked) => {
    expect(await asked({ reports: [report] }).answer()).toBe(worked)
    expect(await asked({ reports: [report], periods: [] }).answer()).toBe(worked)
  })

  it.each([
    ['fiscal_periods', 'down'], ['companies', 'down'], ['annual_report_versions', 'down'], ['company_settings', 'the lock date could not be read'],
  ])('says neither when %s cannot be read', async (table, message) => {
    const books = asked()
    books.setTable(table, { error: { message: 'down' } })
    await expect(books.answer()).rejects.toThrow(message)
  })
})
