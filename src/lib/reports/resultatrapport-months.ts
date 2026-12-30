import type { SupabaseClient } from '@supabase/supabase-js'
import { hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import { firstDayOf, fiscalYearMonths, lastDayOf } from '@/lib/budgets/months'
import { fetchTrialBalanceChart, fetchYearEndEntryIds } from './trial-balance'
import { dimensionFilterBags, type DimensionSelection } from './dimension-filter'
import { mapWithConcurrency } from '@/lib/concurrency'
import { isZeroOre, roundOre } from '@/lib/money'
import { internalAccountingNet } from './internal-accounting'
import {
  alignedResultatrapportWindows,
  resultatrapportPnlRows,
  resultatrapportWindowRows,
  signedAmount,
  type AlignedResultatrapportWindow,
} from './resultatrapport'
import type { Class8GroupKey } from './class-8-groups'
import type { TrialBalanceRow } from '@/types'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

/**
 * Resultatrapport per månad: the resultatrapport for the fiscal year with one
 * column per month and the year as Totalt.
 *
 * Every column is the resultatrapport itself for its window: its rows (the
 * year-end chain left out, 8999 listed as any class-8 account, classes 3-8)
 * laid out by the report's own grouping (alignedResultatrapportWindows), in
 * its sign (credit minus debit), and its class 9 lines below the result. The
 * Totalt column is the year's own window, not a sum of the months; the months
 * add up to it because a trial balance window is additive.
 */

/** One month of the fiscal year. */
export interface ResultatrapportMonth {
  /** 'YYYY-MM'. */
  month: string
  /** The month's first and last day inside the fiscal year (a first year may start mid month). */
  start: string
  end: string
  /** The month's last day has passed in Sweden; until then its figures are still coming in. */
  complete: boolean
}

/** An amount per month, in the order of `months`, and the year's. */
export interface ResultatrapportMonthsFigures {
  months: number[]
  total: number
}

export interface ResultatrapportMonthsRow extends ResultatrapportMonthsFigures {
  account_number: string
  account_name: string
}

export interface ResultatrapportMonthsSubgroup {
  key: Class8GroupKey
  label: string
  total_label: string
  above_result_after_financial: boolean
  rows: ResultatrapportMonthsRow[]
  subtotal: ResultatrapportMonthsFigures
}

export interface ResultatrapportMonthsGroup {
  class: number
  class_label: string
  rows: ResultatrapportMonthsRow[]
  subtotal: ResultatrapportMonthsFigures
  /** Class 8 only: its rows in the uppställningsform's blocks, as the resultatrapport shows them. */
  subgroups?: ResultatrapportMonthsSubgroup[]
}

export interface ResultatrapportMonthsReport {
  months: ResultatrapportMonth[]
  groups: ResultatrapportMonthsGroup[]
  /** Omitted when class 8 has no block above the line, as in the resultatrapport. */
  result_after_financial?: { label: string } & ResultatrapportMonthsFigures
  /** Beräknat resultat. */
  net_result: ResultatrapportMonthsFigures
  /**
   * BAS class 9, which net_result leaves out, and net_result with it. Only
   * when class 9 is not zero in the year or in a month (internal-accounting.ts).
   */
  internal_accounting?: { amount: ResultatrapportMonthsFigures; result: ResultatrapportMonthsFigures }
  period: { start: string; end: string }
  /**
   * The verifikat the report leaves out (the year-end chain,
   * fetchYearEndEntryIds). A cell's huvudbok lines leave them out too, so
   * the lines add up to the cell.
   */
  left_out_entry_ids: string[]
}

/** The fiscal year's months, each clamped to the year, and whether it has ended on `today`. */
export function fiscalYearMonthWindows(periodStart: string, periodEnd: string, today: string): ResultatrapportMonth[] {
  return fiscalYearMonths(periodStart, periodEnd).map((month) => {
    const first = firstDayOf(month)
    const last = lastDayOf(month)
    const end = last < periodEnd ? last : periodEnd
    return {
      month,
      start: first > periodStart ? first : periodStart,
      end,
      complete: hasEnded(end, today),
    }
  })
}

/** One window's amounts by account, by class and by class-8 block. */
function indexWindow(window: AlignedResultatrapportWindow) {
  const rows = new Map<string, number>()
  const classes = new Map<number, number>()
  const blocks = new Map<string, number>()
  for (const group of window.groups) {
    classes.set(group.class, group.subtotal_current)
    for (const row of group.rows) rows.set(row.account_number, row.current_period)
    for (const sub of group.subgroups ?? []) blocks.set(sub.key, sub.subtotal_current)
  }
  return {
    rows,
    classes,
    blocks,
    resultAfterFinancial: window.result_after_financial?.current ?? 0,
    net: window.net_result,
  }
}

/**
 * The grid from the year's rows and each month's rows
 * (resultatrapportWindowRows for the year and for each month window, in the
 * order of `months`). Pure.
 */
export function assembleResultatrapportMonths(input: {
  months: ResultatrapportMonth[]
  period: { start: string; end: string }
  yearRows: TrialBalanceRow[]
  monthRows: TrialBalanceRow[][]
  leftOutEntryIds: string[]
}): ResultatrapportMonthsReport {
  if (input.monthRows.length !== input.months.length) {
    throw new Error('One set of rows per month')
  }
  const windows = [input.yearRows, ...input.monthRows]
  const [year, ...months] = alignedResultatrapportWindows(windows.map(resultatrapportPnlRows))
  const [yearClass9, ...monthsClass9] = windows.map((rows) => internalAccountingNet(rows, signedAmount))
  const yearIndex = indexWindow(year)
  const monthIndexes = months.map(indexWindow)
  const figures = (pick: (index: ReturnType<typeof indexWindow>) => number): ResultatrapportMonthsFigures => ({
    months: monthIndexes.map(pick),
    total: pick(yearIndex),
  })
  const rowFigures = (row: { account_number: string; account_name: string }): ResultatrapportMonthsRow => ({
    account_number: row.account_number,
    account_name: row.account_name,
    ...figures((index) => index.rows.get(row.account_number) ?? 0),
  })

  const groups: ResultatrapportMonthsGroup[] = year.groups.map((group) => ({
    class: group.class,
    class_label: group.class_label,
    rows: group.rows.map(rowFigures),
    subtotal: figures((index) => index.classes.get(group.class) ?? 0),
    ...(group.subgroups
      ? {
          subgroups: group.subgroups.map((sub) => ({
            key: sub.key,
            label: sub.label,
            total_label: sub.total_label,
            above_result_after_financial: sub.above_result_after_financial,
            rows: sub.rows.map(rowFigures),
            subtotal: figures((index) => index.blocks.get(sub.key) ?? 0),
          })),
        }
      : {}),
  }))

  return {
    months: input.months,
    groups,
    ...(year.result_after_financial
      ? {
          result_after_financial: {
            label: year.result_after_financial.label,
            ...figures((index) => index.resultAfterFinancial),
          },
        }
      : {}),
    net_result: figures((index) => index.net),
    ...([yearClass9, ...monthsClass9].every((amount) => isZeroOre(amount))
      ? {}
      : {
          internal_accounting: {
            amount: { months: monthsClass9, total: yearClass9 },
            result: {
              months: monthsClass9.map((amount, index) => roundOre(monthIndexes[index].net + amount)),
              total: roundOre(yearIndex.net + yearClass9),
            },
          },
        }),
    period: input.period,
    left_out_entry_ids: input.leftOutEntryIds,
  }
}

export async function generateResultatrapportMonths(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  options?: {
    /** SIE dim → code filter ({"6":"P001"}, or several codes summed), as on the resultatrapport. */
    dimensions?: DimensionSelection
    /** YYYY-MM-DD; today in Sweden by default. */
    today?: string
  },
): Promise<ResultatrapportMonthsReport> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('period_start, period_end')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  const months = fiscalYearMonthWindows(period.period_start, period.period_end, options?.today ?? todayIsoStockholm())
  // One chart read for every window: it only labels the rows.
  const chart = fetchTrialBalanceChart(supabase, companyId)
  const rowsFor = (window?: { fromDate: string; toDate: string }) =>
    resultatrapportWindowRows(supabase, companyId, fiscalPeriodId, {
      ...window,
      dimensions: options?.dimensions,
      chart,
    })

  // Several codes are read one code at a time in every window
  // (generateTrialBalance), so the months then take turns, a few at once,
  // instead of all reading together.
  const severalCodes = dimensionFilterBags(options?.dimensions).length > 1
  const monthRowsFor = (m: { start: string; end: string }) => rowsFor({ fromDate: m.start, toDate: m.end })
  const [yearRows, leftOutEntryIds, monthRows] = await Promise.all([
    rowsFor(),
    fetchYearEndEntryIds(supabase, companyId, fiscalPeriodId),
    severalCodes ? mapWithConcurrency(months, 3, monthRowsFor) : Promise.all(months.map(monthRowsFor)),
  ])

  return assembleResultatrapportMonths({
    months,
    period: { start: period.period_start, end: period.period_end },
    yearRows,
    monthRows,
    leftOutEntryIds,
  })
}
