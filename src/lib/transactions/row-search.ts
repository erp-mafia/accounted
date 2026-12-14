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

/** A bank row against a query from rowSearchQuery; an empty query matches every row. */
export function bankRowMatchesSearch(
  row: { description?: string | null; date: string; amount: number },
  query: string,
): boolean {
  if (!query) return true
  return (
    (row.description ?? '').toLowerCase().includes(query) ||
    row.date.includes(query) ||
    String(row.amount).includes(query)
  )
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
