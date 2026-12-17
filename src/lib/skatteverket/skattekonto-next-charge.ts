import { roundOre } from '@/lib/money'

/** One of Skatteverket's kommande rows, as the next charge reads it. */
export interface SkattekontoUpcomingRow {
  transaktionsdatum: string
  forfallodatum: string | null
  belopp_skatteverket: number | string
}

export interface SkattekontoNextCharge {
  /** The day Skatteverket draws (forfallodatum, else transaktionsdatum). */
  due: string
  /** Everything drawn that day, as a positive amount. */
  amount: number
  /** Number of rows that day. */
  count: number
}

/**
 * The next day Skatteverket draws money from the skattekonto: the first due
 * day from `today` on whose kommande rows together take money out. A day that
 * sums to money back is no charge, and nothing is paid in for it. Ignored rows
 * belong in `rows`: Skatteverket draws them whatever our flag says.
 */
export function nextSkattekontoCharge(rows: readonly SkattekontoUpcomingRow[], today: string): SkattekontoNextCharge | null {
  const dueOf = (row: SkattekontoUpcomingRow) => row.forfallodatum ?? row.transaktionsdatum
  const days = [...new Set(rows.map(dueOf))].filter((day) => day >= today).sort()
  for (const due of days) {
    const drawn = rows.filter((row) => dueOf(row) === due)
    const amount = roundOre(-drawn.reduce((sum, row) => sum + Number(row.belopp_skatteverket), 0))
    if (amount > 0) return { due, amount, count: drawn.length }
  }
  return null
}
