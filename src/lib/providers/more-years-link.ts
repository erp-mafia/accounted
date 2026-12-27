/**
 * Deep link to the next run of a move whose history is longer than one run
 * may fetch: the import page opens the connected system's year picker, with
 * the oldest years not imported yet ticked (./year-selection). The onboarding
 * guide's last page builds it and the import page reads it, so the format
 * lives here and nowhere else.
 */

export const MORE_YEARS_PARAM = 'more_years'

export function moreYearsHref(provider: string): string {
  return `/import?mode=migration&provider=${encodeURIComponent(provider)}&${MORE_YEARS_PARAM}=1`
}

/** Whether the import page was opened by that link. */
export function asksForMoreYears(params: Pick<URLSearchParams, 'get'>): boolean {
  return params.get('mode') === 'migration' && params.get(MORE_YEARS_PARAM) === '1'
}
