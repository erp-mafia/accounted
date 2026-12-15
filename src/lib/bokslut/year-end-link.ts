const YEAR_END_PATH = '/bookkeeping/year-end'

/**
 * The address of a link out of the Bokslut page about `periodId`. The
 * year-end pages are linked to per year (?period=); every other page shows
 * the app-wide year, which the link makes follow instead (FiscalYearLink).
 */
export function yearEndLinkHref(href: string, periodId: string): string {
  if (!href.startsWith(YEAR_END_PATH) || /[?&]period=/.test(href)) return href
  return `${href}${href.includes('?') ? '&' : '?'}period=${encodeURIComponent(periodId)}`
}
