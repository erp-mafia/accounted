import type { SortDirection } from '@/lib/hooks/use-url-sort'

/**
 * The bank row list's sort (Pengar > Bankrader, both Att bokföra and Alla):
 * the Datum and Belopp heads toggle it, ?sort=&dir= keeps it. Newest first
 * is the default and what the list always showed.
 */
export const TX_SORT_COLUMNS = ['date', 'amount'] as const
export type TxSortColumn = (typeof TX_SORT_COLUMNS)[number]
export const TX_SORT_DEFAULT_COLUMN: TxSortColumn = 'date'
export const TX_SORT_DEFAULT_DIRECTION: SortDirection = 'desc'

export interface TxSort {
  column: TxSortColumn
  direction: SortDirection
}

/** What a list row is sorted on: its booking date and its signed amount (as shown in Belopp). */
export interface TxSortKeys {
  date: string
  amount: number
}

/** The primary key only: rows equal on it compare 0. */
function comparePrimary(a: TxSortKeys, b: TxSortKeys, sort: TxSort): number {
  const sign = sort.direction === 'asc' ? 1 : -1
  if (sort.column === 'amount') return sign * Math.sign(a.amount - b.amount)
  return sign * (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
}

/**
 * Orders two rows by the sort. Equal amounts fall back to newest first;
 * equal dates compare 0, so a stable sort keeps the caller's own order
 * among them (bank before skattekonto, suggested matches first).
 */
export function compareTxRows(a: TxSortKeys, b: TxSortKeys, sort: TxSort): number {
  const primary = comparePrimary(a, b, sort)
  if (primary !== 0 || sort.column === 'date') return primary
  return a.date < b.date ? 1 : a.date > b.date ? -1 : 0
}

/**
 * The same order for a list whose rows may lack a date or an amount (a
 * document not read yet, a question about no sum): without the one sorted on
 * a row comes last, whichever way the sort goes, in the order it came.
 */
export function compareIncompleteRows(
  a: { date: string | null; amount: number | null },
  b: { date: string | null; amount: number | null },
  sort: TxSort,
): number {
  const lacksA = a[sort.column] === null
  const lacksB = b[sort.column] === null
  if (lacksA || lacksB) return Number(lacksA) - Number(lacksB)
  return compareTxRows({ date: a.date ?? '', amount: a.amount ?? 0 }, { date: b.date ?? '', amount: b.amount ?? 0 }, sort)
}

/** The server order of the paged window: the sort, then id so offset paging never skips or repeats ties. */
export function txSortOrder(sort: TxSort): Array<{ column: 'date' | 'amount' | 'id'; ascending: boolean }> {
  return [
    { column: sort.column, ascending: sort.direction === 'asc' },
    { column: 'id', ascending: true },
  ]
}

/**
 * The last row of a paged window, with the sort it was paged in. Rows that
 * sort after it are not loaded contiguously yet: only the pending and
 * ignored rows the page loads in full sit there, and listing them would read
 * as missing rows.
 */
export interface TxWindowEdge extends TxSortKeys {
  sort: TxSort
}

/** Whether a row lies inside the window that ends at `edge` (null: everything is loaded). Ties at the edge count as inside. */
export function isInsideTxWindow(row: TxSortKeys, edge: TxWindowEdge | null): boolean {
  return edge === null || comparePrimary(row, edge, edge.sort) <= 0
}
