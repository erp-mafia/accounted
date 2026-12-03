/**
 * Accounts that hold the särskild löneskatt på pensionskostnader as booked:
 * BAS 7530 Särskild löneskatt, 7532 Särskild löneskatt pensionskostnader,
 * deklarationspost, and 7533 Särskild löneskatt för pensionskostnader. The
 * cost "kan bokföras på konto 7530 Särskild löneskatt eller på konto 7532 ...
 * /7533" (FAR, Redovisa rätt, Särskild löneskatt på pensionskostnader). Not
 * 7531: the tax on vissa förvärvsinkomster (lag 1990:659), another tax.
 *
 * What these accounts hold for the year is what the INK2 1.4 check
 * (sarskild-loneskatt-underlag.ts) and the year-end calculator
 * (lib/bokslut/tax-provision/sarskild-loneskatt-calculator.ts) count as
 * already booked. A leaf beside the INK2 check: the ledger kernel may not
 * import the year-end block, the other way round is allowed.
 */
export const BOOKED_SLP_ACCOUNTS: readonly string[] = ['7530', '7532', '7533']

export function isBookedSlpAccount(accountNumber: string): boolean {
  return BOOKED_SLP_ACCOUNTS.includes(accountNumber)
}

/**
 * How far the booked tax may be from 24,26 % of the base and still be the
 * year's tax: booked month by month in whole kronor, each booking rounds by
 * up to 50 öre, so a year of twelve to eighteen bookings drifts up to 9 kr.
 * Within it the year-end proposes nothing more and the INK2 1.4 check stays
 * quiet.
 */
export const BOOKED_SLP_TOLERANCE_KR = 10
