/**
 * The two räkenskapsår the size class is judged on (eligibility.ts): 2025 and
 * 2024, the years before a 2026 report. A year is its figures in the order
 * medelantal anställda, balansomslutning, nettoomsättning, null for one that
 * is not known; or the reason its books give none; or null, not in Accounted.
 */
import type { AnnualReportMetricsYear, AnnualReportSizeMetrics } from '@/lib/bokslut/arsredovisning/compliance-types'
import type { PreviousYearGap } from '@/lib/bokslut/arsredovisning/eligibility'

type SizeYear = readonly [employees: number | null, balanceSheetTotal: number | null, netRevenue: number | null] | PreviousYearGap | null

function yearOf(name: string, year: SizeYear): AnnualReportMetricsYear | null {
  if (year === null) return null
  if (typeof year === 'string') return { name, gap: year, employees: null, balance_sheet_total: null, net_revenue: null }
  return { name, gap: null, employees: year[0], balance_sheet_total: year[1], net_revenue: year[2] }
}

export function sizeMetrics(year2025: SizeYear, year2024: SizeYear): AnnualReportSizeMetrics {
  return { previous: yearOf('2025', year2025), earlier: yearOf('2024', year2024) }
}
