import { isIsoDateShaped } from '@/lib/invariants/iso-date'

/**
 * The address of Matcha manuellt for the skattekonto, from a place that just
 * said which row to link there. The view shows one räkenskapsår, narrowed to
 * a period it opens on (this month), and the rows somebody is sent there with
 * are usually older: a row from the previous system's months, met when it is
 * about to be booked a second time. `rowDate` is that row's date, and the
 * view opens on the whole räkenskapsår it lies in, so the row and the
 * verifikat that hold it are both in the lists.
 */
export function skattekontoManualMatchHref(rowDate?: string | null): string {
  return `/reconciliation?${withManualMatch(new URLSearchParams({ account: 'skattekonto' }), rowDate).toString()}`
}

/** `params` in Matcha manuellt, on the year of `rowDate` when one is named; every other param is kept. */
export function withManualMatch(params: URLSearchParams, rowDate?: string | null): URLSearchParams {
  const next = new URLSearchParams(params)
  next.set('mode', 'match')
  if (rowDate) next.set('date', rowDate)
  return next
}

/** The row date an address names, or null; a malformed one is dropped, never guessed. */
export function manualMatchDate(params: { get(name: string): string | null }): string | null {
  const date = params.get('date')
  return date && isIsoDateShaped(date) ? date : null
}
