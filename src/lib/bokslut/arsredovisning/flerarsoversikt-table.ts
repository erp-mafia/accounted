/**
 * The flerårsöversikt as a table, laid out the way a Swedish annual report
 * prints it: one row per key figure under its heading, one column per year,
 * the newest year first (leftmost after the headings). The K2 and K3 PDFs
 * (FlerarsoversiktPdfTable) and the screens that show the
 * förvaltningsberättelse (OverviewTable) lay the table out with
 * flerarsoversiktTable; the iXBRL document (renderFlerarsoversikt) lists the
 * same figures in the same order under the same headings, its columns
 * already newest first in its input (column n is context period<n>). Types
 * only, so a client component may import it.
 */
import type { FlerarsoversiktRow } from './types'

/** A key figure of the flerårsöversikt. */
export type FlerarsoversiktFigure = 'net_revenue' | 'result_after_financial' | 'balance_sheet_total' | 'soliditet'

/** Each figure's row heading in the annual report: the taxonomy's own labels (TA §2.20). */
export const FLERARSOVERSIKT_FIGURE_LABELS: Readonly<Record<FlerarsoversiktFigure, string>> = {
  net_revenue: 'Nettoomsättning',
  result_after_financial: 'Resultat efter finansiella poster',
  balance_sheet_total: 'Balansomslutning',
  soliditet: 'Soliditet (%)',
}

/**
 * The figures the table lists, top to bottom: nettoomsättning, resultat
 * efter finansiella poster, balansomslutning when a year carries it (a K3
 * year, FlerarsoversiktRow.balance_sheet_total), soliditet.
 */
export function flerarsoversiktFigures(withBalanceSheetTotal: boolean): FlerarsoversiktFigure[] {
  return withBalanceSheetTotal
    ? ['net_revenue', 'result_after_financial', 'balance_sheet_total', 'soliditet']
    : ['net_revenue', 'result_after_financial', 'soliditet']
}

export interface FlerarsoversiktTableRow {
  figure: FlerarsoversiktFigure
  /** The row heading (FLERARSOVERSIKT_FIGURE_LABELS). */
  label: string
  /** Soliditet, in percent; every other figure is an amount in whole kronor. */
  percent: boolean
  /** One cell per column, in the columns' order; null where the year has no figure. */
  values: Array<number | null>
}

export interface FlerarsoversiktTable {
  /** The column headings: each year's name, the newest first. */
  years: string[]
  /** Which of those years the person stated by hand: the screens say so, the documents do not. */
  stated: boolean[]
  /** The key figures, top to bottom (flerarsoversiktFigures). */
  rows: FlerarsoversiktTableRow[]
}

function figureValue(row: FlerarsoversiktRow, figure: FlerarsoversiktFigure): number | null {
  switch (figure) {
    case 'net_revenue':
      return row.net_revenue
    case 'result_after_financial':
      return row.result_after_financial
    case 'balance_sheet_total':
      return row.balance_sheet_total ?? null
    case 'soliditet':
      return row.soliditet_pct
  }
}

/**
 * The report's flerårsöversikt (one entry per year, oldest first, as
 * build-data gives it) as the table: a column per year, newest first, and a
 * row per key figure. The values stay as the report states them; the
 * renderer formats them, in kronor or thousands of kronor.
 */
export function flerarsoversiktTable(overview: readonly FlerarsoversiktRow[]): FlerarsoversiktTable {
  const columns = [...overview].reverse()
  const figures = flerarsoversiktFigures(overview.some((row) => row.balance_sheet_total !== undefined))
  return {
    years: columns.map((row) => row.year),
    stated: columns.map((row) => row.stated !== undefined),
    rows: figures.map((figure) => ({
      figure,
      label: FLERARSOVERSIKT_FIGURE_LABELS[figure],
      percent: figure === 'soliditet',
      values: columns.map((row) => figureValue(row, figure)),
    })),
  }
}
