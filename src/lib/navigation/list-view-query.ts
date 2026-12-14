/**
 * A client-side list's view in its own address.
 *
 * A list that searches, filters and sorts in the browser keeps what the
 * person chose in its query, so the browser's Back from a record, the
 * record's link back to the list (listReturnHref in ./list-context.ts), a
 * reload and a shared link all open the list as it was. The verifikat list
 * does the same with keys of its own (lib/bookkeeping/verifikat-list-query.ts).
 *
 * Keys, each left out at its default:
 *   q=acme                 the search text
 *   sort=amount&dir=desc   the column the list is ordered by, and which way
 * and the view keys a list names itself (?status=, ?tab=, ?group=).
 *
 * The readers run once, when the list opens; from then on the list's state
 * is the view and the address follows it (lib/hooks/use-list-view-address.ts).
 * Anything unreadable is left at the list's default.
 */

/** The search text's key, shared by every list. */
export const LIST_SEARCH_KEY = 'q'

export type ListSortDirection = 'asc' | 'desc'

export interface ListSort<C extends string> {
  column: C
  direction: ListSortDirection
}

/** The view keys a list writes; null or '' is the key's default and leaves it out. */
export type ListViewKeys = Readonly<Record<string, string | null>>

type QueryReader = { get(name: string): string | null }

/** The search text the list opens with: ?q=, trimmed; '' without one. */
export function readListSearch(params: QueryReader): string {
  return params.get(LIST_SEARCH_KEY)?.trim() ?? ''
}

/**
 * The order the list opens in: ?sort= names one of `columns` and ?dir= the
 * direction, ascending without one. An unknown column or direction is no
 * order of its own: null, the list's default.
 */
export function readListSort<C extends string>(
  params: QueryReader,
  columns: readonly C[],
): ListSort<C> | null {
  const column = params.get('sort')
  const direction = params.get('dir') ?? 'asc'
  if (column === null || !(columns as readonly string[]).includes(column)) return null
  if (direction !== 'asc' && direction !== 'desc') return null
  return { column: column as C, direction }
}

/** The order as view keys: both left out while the list is in its default order. */
export function listSortKeys(sort: ListSort<string> | null): { sort: string | null; dir: string | null } {
  return { sort: sort?.column ?? null, dir: sort?.direction ?? null }
}

/**
 * `base` with the view written in: each of `keys` replaced (trimmed), or
 * removed at its default, and every other parameter kept where it was. A
 * view at its defaults writes nothing, so the untouched list stays at its
 * plain path.
 */
export function listViewQuery(base: string, keys: ListViewKeys): string {
  const params = new URLSearchParams(base)
  for (const [key, value] of Object.entries(keys)) {
    const written = value?.trim()
    if (written) params.set(key, written)
    else params.delete(key)
  }
  return params.toString()
}

/** The list's address for a query: its plain path when the query is empty. */
export function listViewHref(listPath: string, query: string): string {
  return query ? `${listPath}?${query}` : listPath
}
