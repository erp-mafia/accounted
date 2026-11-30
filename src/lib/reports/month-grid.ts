import { roundOre } from '@/lib/money'
import {
  isPlainKeyFree,
  type ArrowKeyEventLike,
  type OverlayProbeDocument,
} from '@/lib/hooks/detail-pager-guards'
import type { ResultatrapportMonthsGroup, ResultatrapportMonthsSubgroup } from './resultatrapport-months'

/**
 * The client-side rules of the resultatrapport's per-month view
 * (components/reports/lazy-views/ResultatrapportMonthsView.tsx): which view
 * the report opens in, the month headers, moving the selected cell with the
 * keyboard and the huvudbok lines behind a cell. Pure: safe in client bundles.
 */

/** The two ways to read the resultatrapport: one period with its comparison, or the year per month. */
export const RESULTATRAPPORT_VIEWS = ['period', 'months'] as const
export type ResultatrapportView = (typeof RESULTATRAPPORT_VIEWS)[number]

/** localStorage prefix of the remembered view, per company, as the report family's other choices. */
export const RESULTATRAPPORT_VIEW_STORAGE_PREFIX = 'Accounted:report-view:resultatrapport:'

/** A stored value back to a view; anything else opens the period view. */
export function parseResultatrapportView(raw: string | null | undefined): ResultatrapportView {
  return raw === 'months' ? 'months' : 'period'
}

/**
 * Class 8's blocks in the order the resultatrapport shows them: the blocks
 * above Resultat efter finansiella poster, the line, then the rest.
 */
export function splitAtResultAfterFinancial(subgroups: readonly ResultatrapportMonthsSubgroup[]): {
  above: ResultatrapportMonthsSubgroup[]
  below: ResultatrapportMonthsSubgroup[]
} {
  return {
    above: subgroups.filter((sub) => sub.above_result_after_financial),
    below: subgroups.filter((sub) => !sub.above_result_after_financial),
  }
}

/** The grid's accounts from top to bottom, as the rows are drawn. */
export function monthGridAccounts(groups: readonly ResultatrapportMonthsGroup[]): string[] {
  return groups.flatMap((group) => {
    if (!group.subgroups) return group.rows.map((row) => row.account_number)
    const { above, below } = splitAtResultAfterFinancial(group.subgroups)
    return [...above, ...below].flatMap((sub) => sub.rows.map((row) => row.account_number))
  })
}

/**
 * The month headers: the short month name, with the year on the first month
 * and on each January when the year runs over a new year (a broken or
 * extended räkenskapsår), so no two headers read the same. `months` are
 * 'YYYY-MM', `locale` the UI language.
 */
export function monthColumnLabels(months: readonly string[], locale: string): string[] {
  const spansYears = months.length > 0 && months[0].slice(0, 4) !== months[months.length - 1].slice(0, 4)
  return months.map((month, index) =>
    monthName(month, locale, 'short', spansYears && (index === 0 || month.endsWith('-01'))),
  )
}

/** A month in running text ("november 2026"). */
export function monthLongLabel(month: string, locale: string): string {
  return monthName(month, locale, 'long', true)
}

function monthName(month: string, locale: string, form: 'short' | 'long', withYear: boolean): string {
  const [year, monthNumber] = month.split('-').map(Number)
  const text = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'sv-SE', {
    month: form,
    ...(withYear ? { year: 'numeric' as const } : {}),
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, monthNumber - 1, 1)))
  if (form === 'long') return text
  // A column head: no abbreviation dot ("jan."), sentence case.
  const bare = text.replace(/\./g, '')
  return bare.charAt(0).toLocaleUpperCase(locale) + bare.slice(1)
}

export type MonthGridKeyAction = 'left' | 'right' | 'up' | 'down' | 'close'

/**
 * What a keydown inside the grid or its panel does: the arrows move the
 * selected cell, Esc closes the panel. Null whenever something nearer the
 * user owns the key: a field being typed in, an open overlay, a modifier
 * (isPlainKeyFree, the guards the verifikat pager uses).
 */
export function resolveMonthGridKey(e: ArrowKeyEventLike, doc: OverlayProbeDocument): MonthGridKeyAction | null {
  const action = keyAction(e.key)
  if (action === null) return null
  return isPlainKeyFree(e, doc) ? action : null
}

function keyAction(key: string): MonthGridKeyAction | null {
  switch (key) {
    case 'ArrowLeft':
      return 'left'
    case 'ArrowRight':
      return 'right'
    case 'ArrowUp':
      return 'up'
    case 'ArrowDown':
      return 'down'
    case 'Escape':
      return 'close'
    default:
      return null
  }
}

/** The selected cell: an account and a month (an index into the report's months). */
export interface MonthGridCell {
  account: string
  month: number
}

/**
 * The cell an arrow moves to: left and right change month, up and down
 * account, in the order the rows are drawn. At an edge the selection stays.
 */
export function moveMonthGridCell(
  cell: MonthGridCell,
  action: Exclude<MonthGridKeyAction, 'close'>,
  accounts: readonly string[],
  monthCount: number,
): MonthGridCell {
  if (action === 'left') return { ...cell, month: Math.max(0, cell.month - 1) }
  if (action === 'right') return { ...cell, month: Math.min(monthCount - 1, cell.month + 1) }
  const index = accounts.indexOf(cell.account)
  if (index === -1) return cell
  const next = action === 'up' ? Math.max(0, index - 1) : Math.min(accounts.length - 1, index + 1)
  return { ...cell, account: accounts[next] }
}

/** A huvudbok line as the general ledger lines route returns it. */
export interface MonthCellSourceLine {
  journal_entry_id: string
  debit: number
  credit: number
}

/**
 * The huvudbok lines behind one cell: the account's lines in the month
 * without the verifikat the report leaves out (left_out_entry_ids), each
 * with its amount in the report's sign (credit minus debit, as signedAmount
 * reads a trial balance row), so the lines add up to the cell. Also how many
 * verifikat were left out.
 */
export function monthCellLines<L extends MonthCellSourceLine>(
  lines: readonly L[],
  leftOutEntryIds: ReadonlySet<string>,
): { lines: Array<L & { amount: number }>; leftOutVouchers: number } {
  const kept: Array<L & { amount: number }> = []
  const leftOut = new Set<string>()
  for (const line of lines) {
    if (leftOutEntryIds.has(line.journal_entry_id)) {
      leftOut.add(line.journal_entry_id)
      continue
    }
    kept.push({ ...line, amount: roundOre(line.credit - line.debit) })
  }
  return { lines: kept, leftOutVouchers: leftOut.size }
}
