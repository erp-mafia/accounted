/**
 * Booking a cash account's bank rows one day at a time, as a
 * samlingsverifikat per day (Bokför i klump, components/transactions/
 * BulkBookDialog.tsx). The decision inbox folds a payment provider's balance
 * events into one row per cash account (lib/worklist/next-step-list.ts
 * foldRows); its action leads to Bankrader narrowed to that account with the
 * BOOK_PER_DAY_PARAM marker, and Bankrader then says how the rows are booked
 * and selects the next set Bokför i klump takes.
 *
 * Which rows one samlingsverifikat may hold is the bulk book's own test
 * (lib/transactions/bulk-book.ts rowShapeRefusal: BFL 5 kap 6 § allows one
 * gemensam verifikation for likartade affärshändelser of one day): at least
 * two rows, one date, one direction. bulkBookable is the list's copy of it,
 * so the button never offers a set the server is sure to refuse.
 *
 * Pure: no client, no I/O, no React.
 */

/** The query parameter that marks a visit to Bankrader made to book an account's rows per day. */
export const BOOK_PER_DAY_PARAM = 'samlat'

/** Bankrader narrowed to one cash account, opened to book its rows per day. */
export function bookPerDayHref(cashAccountId: string): string {
  return `/transactions?source=acct:${cashAccountId}&${BOOK_PER_DAY_PARAM}=1`
}

/** Whether a visit to Bankrader came to book one account's rows per day: the marker and an account filter. */
export function isBookPerDayVisit(source: string | null, marker: string | null): boolean {
  return marker === '1' && source != null && source.startsWith('acct:') && source.length > 'acct:'.length
}

/** What a row needs for the test: its date and its signed amount. */
export interface BookPerDayRow {
  id: string
  date: string
  amount: number
}

/**
 * What a row is booked as: its suggested template (Bankrader's row
 * proposal, lib/transactions/category-suggestions.ts rowProposal). Rows of
 * one set share it, so one samlingsverifikat never holds a fee beside a
 * payout ("likartade affärshändelser", BFL 5 kap 6 §); a row without a
 * suggestion is decided on its own. Null for no suggestion.
 */
export type BookPerDayKind = (row: BookPerDayRow) => string | null

/** A row's direction as the bulk book reads it: money in, or everything else. */
function directionOf(row: Pick<BookPerDayRow, 'amount'>): 'in' | 'out' {
  return row.amount > 0 ? 'in' : 'out'
}

/** The fewest rows one samlingsverifikat holds: a single row is booked on its own. */
export const BULK_BOOK_MIN_ROWS = 2

/** Whether these rows may be booked as one samlingsverifikat: at least two, one date and one direction. */
export function bulkBookable(rows: readonly Pick<BookPerDayRow, 'date' | 'amount'>[]): boolean {
  if (rows.length < BULK_BOOK_MIN_ROWS) return false
  const first = rows[0]!
  return rows.every((row) => row.date === first.date && directionOf(row) === directionOf(first))
}

/** The next set to book as one samlingsverifikat. */
export interface BookingDay {
  date: string
  direction: 'in' | 'out'
  /** The template its rows are suggested; null when sets are not split by kind. */
  kind: string | null
  ids: string[]
}

/**
 * The next rows to book together: the oldest day that has at least two rows
 * of one direction (and, given `kindOf`, one suggested template), its
 * incoming rows before its outgoing ones. A row of 0 kr is left out (the
 * bulk book refuses it), and so is a day's only row of a direction or kind:
 * it is booked on its own, as is a row `kindOf` finds no suggestion for.
 * Null when no day has such a set.
 */
export function nextBookingDay(rows: readonly BookPerDayRow[], kindOf?: BookPerDayKind): BookingDay | null {
  const sets = new Map<string, BookingDay>()
  for (const row of rows) {
    if (row.amount === 0 || !row.date) continue
    const kind = kindOf ? kindOf(row) : null
    if (kindOf && kind === null) continue
    const direction = directionOf(row)
    const key = `${row.date}|${direction}|${kind ?? ''}`
    const set = sets.get(key) ?? { date: row.date, direction, kind, ids: [] }
    set.ids.push(row.id)
    sets.set(key, set)
  }
  let next: BookingDay | null = null
  for (const set of sets.values()) {
    if (set.ids.length < BULK_BOOK_MIN_ROWS) continue
    const earlier = !next || set.date < next.date
    const sameDayBetter = next !== null && set.date === next.date && (
      (set.direction === 'in' && next.direction === 'out') ||
      (set.direction === next.direction && set.ids.length > next.ids.length)
    )
    if (earlier || sameDayBetter) next = set
  }
  return next
}
