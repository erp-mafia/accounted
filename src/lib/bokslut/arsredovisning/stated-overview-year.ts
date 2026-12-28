/**
 * A year of the flerårsöversikt as the person states it, for a year whose
 * figures are not in the books (flerarsoversikt-years.ts says which years).
 * The figures are those the year's adopted årsredovisning printed: an error
 * corrected since does not change them (BFNAR 2016:10, the kommentar to
 * punkt 2.12 and to 5.5), and a company that has gone over to K2 need not
 * recalculate them (punkt 20.9). Its own module so the request schemas and
 * the form, which the client imports, do not reach the report builder.
 */
import { roundThousands } from '@/lib/bokslut/ixbrl/thousand-kronor'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { parseDecimalInput } from '@/lib/money'
import { formatRowAmount } from '@/lib/utils'
import { COMPARISON_FIGURE_LIMIT, parseComparisonFigureInput } from './comparison-figure-amount'

/** What is stated for a year: its first day and its figures. */
export interface StatedOverviewFigures {
  period_start: string
  /** Whole kronor, as every amount of the flerårsöversikt is kept (also when it prints in tkr). */
  net_revenue: number
  result_after_financial: number
  /** Percent, one decimal at most: what the document prints. */
  soliditet_pct: number
  /** K3 only: balansomslutning, which K2's flerårsöversikt does not have. */
  balance_sheet_total?: number
}

export interface StatedOverviewYear extends StatedOverviewFigures {
  period_end: string
}

/** The stated years as they are stored, by the last day of each year. */
export type StatedOverviewYears = Record<string, StatedOverviewFigures>

/** A save's change: a year sent replaces that year, null removes it; null for the whole field removes them all. */
export type StatedOverviewYearsPatch = Record<string, StatedOverviewFigures | null> | null

/** A company whose assets are almost gone can owe them many thousand times over. */
const SOLIDITET_MIN = -1_000_000

/** Why an amount cannot be stated, or null when it can. */
export function overviewAmountIssue(amount: number): string | null {
  if (!Number.isInteger(amount)) return 'Beloppen i flerårsöversikten anges i hela kronor.'
  if (Math.abs(amount) >= COMPARISON_FIGURE_LIMIT) return 'Beloppet är för stort.'
  return null
}

/** Why a soliditet cannot be stated, or null when it can: justerat eget kapital is never more than the balansomslutning it is a share of. */
export function overviewSoliditetIssue(percent: number): string | null {
  if (!Number.isFinite(percent) || Math.round(percent * 10) / 10 !== percent) return 'Soliditeten anges i procent med högst en decimal.'
  if (percent > 100) return 'Soliditeten kan inte vara mer än 100 procent.'
  if (percent < SOLIDITET_MIN) return 'Soliditeten är för låg.'
  return null
}

const isAmount = (value: unknown): value is number => typeof value === 'number' && overviewAmountIssue(value) === null

/** The stored years, newest first. An entry that is not a whole stated year is left out: half a year never prints. */
export function normalizeStatedOverviewYears(stored: unknown): StatedOverviewYear[] {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return []
  return Object.entries(stored)
    .flatMap(([period_end, entry]: [string, unknown]): StatedOverviewYear[] => {
      if (!entry || typeof entry !== 'object') return []
      const { period_start, net_revenue, result_after_financial, soliditet_pct, balance_sheet_total } = entry as Record<string, unknown>
      if (typeof period_start !== 'string' || !isSaneDateString(period_start)) return []
      if (!isSaneDateString(period_end) || period_end <= period_start) return []
      if (!isAmount(net_revenue) || !isAmount(result_after_financial)) return []
      if (typeof soliditet_pct !== 'number' || overviewSoliditetIssue(soliditet_pct) !== null) return []
      return [
        {
          period_start,
          period_end,
          net_revenue,
          result_after_financial,
          soliditet_pct,
          ...(isAmount(balance_sheet_total) ? { balance_sheet_total } : {}),
        },
      ]
    })
    .sort((a, b) => b.period_end.localeCompare(a.period_end))
}

/** The stored years with a save's change applied (StatedOverviewYearsPatch). */
export function mergeStatedOverviewYears(stored: unknown, patch: StatedOverviewYearsPatch): StatedOverviewYears {
  if (patch === null) return {}
  const merged: StatedOverviewYears = {}
  for (const { period_end, ...figures } of normalizeStatedOverviewYears(stored)) merged[period_end] = figures
  for (const [periodEnd, figures] of Object.entries(patch)) {
    if (figures === null) delete merged[periodEnd]
    else merged[periodEnd] = figures
  }
  return merged
}

/** A stated year as the form holds it: the text of each field. */
export interface OverviewYearDraft {
  period_start: string
  net_revenue: string
  result_after_financial: string
  balance_sheet_total: string
  soliditet_pct: string
}

export type OverviewYearField = keyof OverviewYearDraft
export type OverviewAmountField = 'net_revenue' | 'result_after_financial' | 'balance_sheet_total'

const PERCENT = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 1, useGrouping: false })

function amountText(amount: number | undefined, thousands: boolean): string {
  if (amount === undefined) return ''
  return formatRowAmount(thousands ? roundThousands(amount) : amount)
}

/** The form as it opens: the stated figures as the table shows them (in tkr when it does), empty for a year not stated yet. */
export function overviewYearDraft(periodStart: string, stated: StatedOverviewYear | null, thousands: boolean): OverviewYearDraft {
  return {
    period_start: periodStart,
    net_revenue: amountText(stated?.net_revenue, thousands),
    result_after_financial: amountText(stated?.result_after_financial, thousands),
    balance_sheet_total: amountText(stated?.balance_sheet_total, thousands),
    soliditet_pct: stated ? PERCENT.format(stated.soliditet_pct) : '',
  }
}

/** What the form reads as: the year, or the fields left empty and the ones that are not a figure the table can hold. */
export type OverviewYearReading =
  | { year: StatedOverviewYear }
  | { year: null; empty: OverviewYearField[]; invalid: OverviewYearField[] }

/**
 * The year the form states. Amounts are typed in the unit the table shows:
 * in tkr a figure is whole thousands, and one left as it opened keeps the
 * kronor it was stated with instead of the thousands it rounds to.
 */
export function readOverviewYearDraft(
  draft: OverviewYearDraft,
  { periodEnd, stated, thousands, withBalanceSheetTotal }: {
    periodEnd: string
    stated: StatedOverviewYear | null
    thousands: boolean
    /** The report shows balansomslutning (K3); one stated for it stays when it does not. */
    withBalanceSheetTotal: boolean
  },
): OverviewYearReading {
  const empty: OverviewYearField[] = []
  const invalid: OverviewYearField[] = []
  const amount = (field: OverviewAmountField): number => {
    const kept = stated?.[field]
    if (kept !== undefined && draft[field].trim() === amountText(kept, thousands)) return kept
    const typed = parseComparisonFigureInput(draft[field])
    if (typed === null) {
      empty.push(field)
      return 0
    }
    const kronor = typed === undefined ? undefined : typed * (thousands ? 1000 : 1)
    if (kronor === undefined || overviewAmountIssue(kronor) !== null || (field === 'balance_sheet_total' && kronor < 0)) {
      invalid.push(field)
      return 0
    }
    return kronor
  }
  if (!draft.period_start) empty.push('period_start')
  else if (!isSaneDateString(draft.period_start) || draft.period_start >= periodEnd) invalid.push('period_start')
  const year: StatedOverviewYear = {
    period_start: draft.period_start,
    period_end: periodEnd,
    net_revenue: amount('net_revenue'),
    result_after_financial: amount('result_after_financial'),
    soliditet_pct: 0,
  }
  if (withBalanceSheetTotal) year.balance_sheet_total = amount('balance_sheet_total')
  else if (stated?.balance_sheet_total !== undefined) year.balance_sheet_total = stated.balance_sheet_total
  const percentText = draft.soliditet_pct.replace(/%\s*$/, '').trim()
  const percent = parseDecimalInput(percentText)
  if (percentText === '') empty.push('soliditet_pct')
  else if (percent === null || overviewSoliditetIssue(percent) !== null) invalid.push('soliditet_pct')
  else year.soliditet_pct = percent
  return empty.length + invalid.length > 0 ? { year: null, empty, invalid } : { year }
}
