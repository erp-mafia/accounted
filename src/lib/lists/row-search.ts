/**
 * What the Transaktioner search finds a row by, in both views (Att bokföra
 * and Alla): its text, its date as written (2026-03) or its amount as stored
 * (-1250.5). One definition, so a row found by its amount while unbooked is
 * found by the same amount once booked.
 */

/** The typed search as every row is matched against it. */
export function rowSearchQuery(term: string): string {
  return term.trim().toLowerCase()
}

/**
 * A bank row against a query from rowSearchQuery; an empty query matches
 * every row. Att bokföra's documents and the Inkorg's rows are found the same
 * way: a date or an amount not read yet finds nothing.
 */
export function bankRowMatchesSearch(
  row: { description?: string | null; date: string | null; amount: number | null },
  query: string,
): boolean {
  if (!query) return true
  return (
    (row.description ?? '').toLowerCase().includes(query) ||
    (row.date ?? '').includes(query) ||
    (row.amount !== null && String(row.amount).includes(query))
  )
}

/** Pages one press of "Sök i alla" reads at most: past them the list says again how far the search reaches. */
export const SEARCH_ALL_PAGE_LIMIT = 10

/**
 * Reads pages one after the other for "Sök i alla", until no page is left,
 * a page fails, `goOn` says stop (the search changed, the view or the page
 * was left) or `limit` pages have been read. Returns how many were read.
 */
export async function readSearchPages(
  readPage: () => Promise<boolean>,
  goOn: () => boolean,
  limit: number = SEARCH_ALL_PAGE_LIMIT,
): Promise<number> {
  let read = 0
  while (read < limit && goOn()) {
    read++
    if (!(await readPage())) break
  }
  return read
}

/** A skattekonto row against a query from rowSearchQuery; an empty query matches every row. */
export function skattekontoRowMatchesSearch(
  row: { transaktionstext?: string | null; transaktionsdatum: string; belopp_skatteverket: number },
  query: string,
): boolean {
  if (!query) return true
  return (
    (row.transaktionstext ?? '').toLowerCase().includes(query) ||
    row.transaktionsdatum.includes(query) ||
    String(row.belopp_skatteverket).includes(query)
  )
}
