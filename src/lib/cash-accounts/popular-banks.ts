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
