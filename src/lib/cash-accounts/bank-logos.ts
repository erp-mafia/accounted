/**
 * Bank logos for the reconciliation rail. Resolved by name (the connection's
 * bank_name from the connect flow, falling back to the account name) against
 * the brand icons committed under public/logos/banks/: the set covers every
 * bank with a live connection in production as of 2026-08-24. No match (the small
 * sparbanker, file-imported accounts) falls back to the monogram; that is a
 * presentation default, never an error.
 */

const BANK_LOGO_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/handelsbanken/, 'handelsbanken'],
  [/swedbank/, 'swedbank'],
  [/\bseb\b/, 'seb'],
  [/nordea/, 'nordea'],
  [/\blunar\b/, 'lunar'],
  [/\bsvea\b/, 'svea'],
  [/l[aä]nsf[oö]rs[aä]kringar/, 'lansforsakringar'],
  [/revolut/, 'revolut'],
  [/\bwise\b/, 'wise'],
  [/danske/, 'danske'],
  [/klarna/, 'klarna'],
  [/northmill/, 'northmill'],
  [/paypal/, 'paypal'],
  [/stripe/, 'stripe'],
  [/\bqliro\b/, 'qliro'],
]

/** A bank as the Koppla banken flow's bank list names it, with its full logo. */
export interface PopularBank {
  bic: string
  name: string
  /** The bank's wordmark under public/logos/banks/wordmarks/. */
  logo: string
  /** In px, set per logo so the wordmarks read as one size. */
  height: number
}

/**
 * The banks companies here connect most, most first (counted per bank over
 * the connections in 2026-12). Hem's Koppla banken block offers them as
 * tiles, and the bank list puts them first (components/bank-feed/bank-help.ts),
 * so both name the same banks in the same order. Every other bank is one
 * search away in that list.
 */
export const POPULAR_BANKS: readonly PopularBank[] = [
  { bic: 'ESSESESS', name: 'SEB', logo: '/logos/banks/wordmarks/seb.png', height: 20 },
  { bic: 'HANDSESS', name: 'Handelsbanken', logo: '/logos/banks/wordmarks/handelsbanken.png', height: 13 },
  { bic: 'LUNADK2B', name: 'Lunar', logo: '/logos/banks/wordmarks/lunar.png', height: 17 },
  { bic: 'SWEDSESS', name: 'Swedbank', logo: '/logos/banks/wordmarks/swedbank.png', height: 22 },
  { bic: 'NDEASESS', name: 'Nordea', logo: '/logos/banks/wordmarks/nordea.png', height: 16 },
]

/**
 * First matching brand icon for any of the candidate names (checked in
 * order), or null for the monogram fallback.
 */
export function bankLogoUrl(...names: Array<string | null | undefined>): string | null {
  for (const name of names) {
    if (!name) continue
    const haystack = name.toLowerCase()
    for (const [pattern, slug] of BANK_LOGO_PATTERNS) {
      if (pattern.test(haystack)) return `/logos/banks/${slug}.png`
    }
  }
  return null
}
