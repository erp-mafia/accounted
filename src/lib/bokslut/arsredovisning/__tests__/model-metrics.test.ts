/**
 * The size metrics behind the ÅRL 1:3 § (större företag) and K2-relief
 * checks must disclose the same employee figure as the note and the iXBRL
 * fact. The skeptic on the medelantal override found the metrics still
 * reading the FTE average while the note used the manual figure: a
 * SIE-migrated company with no employees rows and an override of 60 would
 * have validated as a mindre företag while its own document said 60.
 */
import { describe, it, expect } from 'vitest'
import { reportMetrics } from '../model'
import type { buildArsredovisningData } from '../build-data'

type Report = Awaited<ReturnType<typeof buildArsredovisningData>>

function makeReport(overrides: { withPrevious: boolean; statedColumn?: boolean }): Report {
  return {
    fiscal_period: {
      id: 'fp-2025',
      name: '2025',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
    },
    previous_period: overrides.withPrevious
      ? { id: 'fp-2024', name: '2024', period_start: '2024-01-01', period_end: '2024-12-31' }
      : null,
    forvaltningsberattelse: {
      flerarsoversikt: [
        { year: '2025', net_revenue: 50_000_000 },
        { year: '2024', net_revenue: 50_000_000 },
      ],
    },
    balansrakning: {
      total_assets: 45_000_000,
      total_assets_previous: overrides.withPrevious ? 45_000_000 : null,
    },
    disclosures: overrides.statedColumn ? { comparison_figures: { Nettoomsattning: 50_000_000 } } : {},
  } as unknown as Report
}

const known = (figure: number) => ({ figure, employed: figure > 0 })
const unknown = { figure: null, employed: true }
const lastYear = (booked: boolean) => ({ id: 'fp-2024', period_start: '2024-01-01', period_end: '2024-12-31', loaded: true, booked })

describe('reportMetrics: the employee figures are the ones the report gives (medelantalOfYear)', () => {
  it('takes the figure of the year and of the jämförelseår', () => {
    const metrics = reportMetrics(makeReport({ withPrevious: true }), { medelantal: { current: known(60), previous: known(1) }, comparison: lastYear(true) })
    expect(metrics.current.employees).toBe(60)
    expect(metrics.previous?.employees).toBe(1)
  })

  it('has no metrics for a year before that the report does not have', () => {
    const metrics = reportMetrics(makeReport({ withPrevious: false }), { medelantal: { current: known(2), previous: null }, comparison: null })
    expect(metrics.current.employees).toBe(2)
    expect(metrics.previous).toBeNull()
  })

  it('has no figure for a medelantal that is not known, in either year', () => {
    const metrics = reportMetrics(makeReport({ withPrevious: true }), { medelantal: { current: unknown, previous: unknown }, comparison: lastYear(true) })
    expect(metrics.current).toEqual({ employees: null, balance_sheet_total: 45_000_000, net_revenue: 50_000_000 })
    expect(metrics.previous).toEqual({ employees: null, balance_sheet_total: 45_000_000, net_revenue: 50_000_000 })
  })

  it('has no figures for a jämförelseår with nothing booked, unless the column is stated', () => {
    const statements = { medelantal: { current: known(2), previous: unknown }, comparison: lastYear(false) }
    expect(reportMetrics(makeReport({ withPrevious: true }), statements).previous).toEqual({ employees: null, balance_sheet_total: null, net_revenue: null })
    expect(reportMetrics(makeReport({ withPrevious: true, statedColumn: true }), statements).previous).toEqual({
      employees: null,
      balance_sheet_total: 45_000_000,
      net_revenue: 50_000_000,
    })
  })
})
