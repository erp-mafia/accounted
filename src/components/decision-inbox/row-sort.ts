/**
 * The Inkorg's sort, Bankrader's own (lib/lists/list-sort.ts) over the rows
 * of the shown group: on the date or the amount each row shows (rowFace),
 * until a head is pressed in the group's own order (ownSort).
 *
 * Pure: no client, no I/O, no React.
 */
import { compareIncompleteRows, type TxSort, type TxSortColumn } from '@/lib/lists/list-sort'
import { ownSort, type NextStepList, type NextStepPlace, type NextStepRow } from '@/lib/worklist/next-step-list'
import { rowFace, type RowFaceSources } from './row-face'

/**
 * The sort once a head is pressed, as on Bankrader: the column the rows
 * already run by turns, another starts ascending. A press that arrives at the
 * group's own order is that order again (null). Koppla's is by no column: the
 * press after descending brings it back.
 */
export function pressedSort(sort: TxSort | null, column: TxSortColumn, place: NextStepPlace): TxSort | null {
  const own = ownSort(place)
  const shown = sort ?? own
  const runs = shown?.column === column ? shown.direction : null
  if (own === null && runs === 'desc') return null
  const direction = runs === 'asc' ? 'desc' : 'asc'
  return own?.column === column && own.direction === direction ? null : { column, direction }
}

/**
 * The list with the shown place in the order asked for, every other place as
 * it was; null leaves the list as it is. A fold (a portal's purchases, a
 * feed's rows) stays under the rows that are decided one by one, and the rows
 * in it follow the sort.
 */
export function sortPlace(
  list: NextStepList,
  place: NextStepPlace | null,
  sort: TxSort | null,
  sources: RowFaceSources,
): NextStepList {
  if (sort === null || place === null) return list
  const inOrder = (rows: readonly NextStepRow[]) =>
    rows
      .map((row) => ({ row, date: row.date, amount: rowFace(row, sources).figure.amount }))
      .sort((a, b) => compareIncompleteRows(a, b, sort))
      .map(({ row }) => row)
  const sorted = (rows: readonly NextStepRow[]) => [
    ...inOrder(rows.filter((row) => row.subject.kind !== 'fold')),
    ...rows.flatMap((row) =>
      row.subject.kind === 'fold'
        ? [{ ...row, subject: { ...row.subject, fold: { ...row.subject.fold, members: inOrder(row.subject.fold.members) } } }]
        : [],
    ),
  ]
  if (place === 'pa_vag') return { ...list, onTheWay: sorted(list.onTheWay) }
  return { ...list, groups: list.groups.map((entry) => (entry.group === place ? { ...entry, rows: sorted(entry.rows) } : entry)) }
}
