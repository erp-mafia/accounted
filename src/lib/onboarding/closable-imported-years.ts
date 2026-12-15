/**
 * Imported historical years that can be klarmarkerade (closed in the previous
 * bookkeeping system), and the order to close them in.
 *
 * Closing is a user decision, taken after the underlag from the old system
 * are linked: a klarmarkerat year is closed and locked, and the period-lock
 * triggers then refuse linking further documents to its verifikat. The
 * migration used to klarmarkera these years automatically right after the
 * import, which left migrating customers unable to attach their old
 * underlag without reopening every year (support ticket crm#104).
 */
import { hasEnded } from '@/lib/dates/iso'

export interface ClosableYearInput {
  id: string
  name: string
  period_start: string
  period_end: string
  is_closed: boolean
  closed_externally?: boolean | null
  locked_at: string | null
}

const stillOpen = (p: ClosableYearInput) => !p.is_closed && !p.closed_externally && !p.locked_at

/** The years that have ended, oldest first. */
function endedYears<T extends ClosableYearInput>(periods: readonly T[], today: string): T[] {
  return periods
    .filter((p) => hasEnded(p.period_end, today))
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
}

/**
 * The earlier years one press may klarmarkera: years that have ended, except
 * the latest of them, and are still open and unlocked. The latest ended year
 * is the one the company has its own bokslut to make for, also once the next
 * year is recorded, so it joins them only when the imported books prove that
 * its bokslut was made in the previous system (latestEndedYearToProve).
 * Otherwise it is klarmarkerat on its own on the Bokslut page. These are the
 * candidates by date; the server reads the books and answers which of them
 * the press takes (yearsClosableTogether, close-earlier-year.ts). Oldest first,
 * which is the order closing must run in: a later year closed while an
 * earlier one stays open reads as a gap.
 */
export function closableImportedYears<T extends ClosableYearInput>(periods: readonly T[], today: string): T[] {
  return endedYears(periods, today).slice(0, -1).filter(stillOpen)
}

/**
 * The latest ended year when it may join closableImportedYears on proof: it
 * is still open, and a later year is recorded. The proof itself is read on
 * the server (closedInPreviousSystem), for this one year. Null otherwise.
 */
export function latestEndedYearToProve<T extends ClosableYearInput>(periods: readonly T[], today: string): T | null {
  const latest = endedYears(periods, today).at(-1)
  if (!latest || !stillOpen(latest)) return null
  return periods.some((p) => p.period_start > latest.period_end) ? latest : null
}

export interface CloseYearsResult {
  closed: string[]
  failed: { name: string; message: string } | null
}

/**
 * Close `years` one at a time, in the given order, and stop at the first
 * refusal so no later year is closed while an earlier one stays open.
 * `closeOne` resolves to null on success or to the refusal message.
 */
export async function closeYearsInOrder(
  years: Pick<ClosableYearInput, 'id' | 'name'>[],
  closeOne: (id: string) => Promise<string | null>,
): Promise<CloseYearsResult> {
  const closed: string[] = []
  for (const year of years) {
    let message: string | null
    try {
      message = await closeOne(year.id)
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    if (message !== null) return { closed, failed: { name: year.name, message } }
    closed.push(year.name)
  }
  return { closed, failed: null }
}
