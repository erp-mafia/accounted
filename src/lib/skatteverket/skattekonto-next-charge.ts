import { roundOre } from '@/lib/money'

/** One of Skatteverket's kommande rows, as the coming days read it. */
export interface SkattekontoUpcomingRow {
  transaktionsdatum: string
  forfallodatum: string | null
  belopp_skatteverket: number | string
}

/** A day Skatteverket settles on the skattekonto. */
export interface SkattekontoDraw {
  /** The day (forfallodatum, else transaktionsdatum). */
  due: string
  /** Everything drawn that day; below zero when the day puts money in. */
  amount: number
  /** Number of rows that day. */
  count: number
}

/**
 * What each day from `from` on draws, earliest first. Ignored rows belong in
 * `rows`: Skatteverket draws them whatever our flag says.
 */
export function skattekontoDraws(rows: readonly SkattekontoUpcomingRow[], from: string): SkattekontoDraw[] {
  const dueOf = (row: SkattekontoUpcomingRow) => row.forfallodatum ?? row.transaktionsdatum
  const days = [...new Set(rows.map(dueOf))].filter((day) => day >= from).sort()
  return days.map((due) => {
    const drawn = rows.filter((row) => dueOf(row) === due)
    return { due, amount: roundOre(-drawn.reduce((sum, row) => sum + Number(row.belopp_skatteverket), 0)), count: drawn.length }
  })
}

/**
 * The next day Skatteverket draws money from the skattekonto: the first due
 * day from `today` on whose kommande rows together take money out. A day that
 * sums to money back is no charge, and nothing is paid in for it.
 */
export function nextSkattekontoCharge(rows: readonly SkattekontoUpcomingRow[], today: string): SkattekontoDraw | null {
  return skattekontoDraws(rows, today).find((draw) => draw.amount > 0) ?? null
}
