/**
 * Whether filing the årsredovisning with Bolagsverket is released on this
 * installation. The bolagsverket extension refuses every filing while it is
 * off; core asks here, since it cannot import the extension.
 *
 * Server-side only: the pages read NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED,
 * which releases the section on screen but files nothing by itself.
 */
export function filingReleaseEnabled(): boolean {
  return process.env.BOLAGSVERKET_FILING_ENABLED === 'true'
}
