import { ACCOUNT_NUMBER_RE } from '@/lib/invariants'
import { RESULTATKONTO_FIRST, RESULTATKONTO_LAST } from '../result-account-ranges'

/**
 * BAS 8990-8999, årets resultat: 8990 Resultat and 8999 Årets resultat, both
 * SRU 7450. A previous system or an owner moves the year's result to equity
 * through them by hand (Dr 899x / Cr 2099 for a profit), so their balance
 * mirrors the result instead of adding to it. Reports that compute the year's
 * result leave them out; reports that list accounts (Resultatrapport) show
 * them. One definition, so an omföring through 8990 reads like one through
 * 8999 everywhere.
 */
export function isAretsResultatAccount(account: string): boolean {
  return account >= '8990' && account <= '8999'
}

/**
 * True for an account that holds the year's own income tax as booked: BAS
 * 8910 Skatt som belastar årets resultat and its underkonton 8911-8919 (BAS
 * 2026 lists 8910 as a huvudkonto; an underkonto belongs to it), and 8900.
 * BAS has no account 8900 (89 is the group heading), so it has no other
 * meaning, while the result before tax already leaves it out as income tax
 * (INK2R 3.25 holds 8900-8989): read as anything but the year's tax, a tax
 * booked there would be proposed again. Not 8920 Skatt på grund av ändrad
 * beskattning, 8930 Restituerad skatt, 8940 Uppskjuten skatt or 8980 Övriga
 * skatter: INK2 3.25 holds them too, but BAS gives each another meaning.
 *
 * What these accounts hold is what the bokslut counts as bolagsskatt already
 * booked (getBookedBolagsskatt), what the INK2 check compares with the
 * declared överskott, and whether the year-end preview sees a tax at all.
 */
export function isYearTaxAccount(account: string): boolean {
  return account === '8900' || /^891\d$/.test(account)
}

/**
 * BAS 8999 Årets resultat: the account the year-end closing entry books the
 * year's result through, against the legal form's closing account (Dr 8999 /
 * Cr 2099 for an aktiebolag's profit). The result accounts 3000-8989 keep
 * their balances, so the huvudbok and the resultaträkning show the same
 * figures after the close.
 */
export const ARETS_RESULTAT_CLOSING_ACCOUNT = '8999'

/**
 * Whether a BAS account is one a bokslut books to: 88xx bokslutsdispositioner
 * (periodiseringsfond, överavskrivningar), 89xx skatt och årets resultat, or
 * the legal form's result account (`resultAccount`, 2099 for an aktiebolag,
 * from the form profile). An SIE append flags vouchers that carry one (issue
 * #108): they change the year's closing balance, which a next year with a
 * posted IB then no longer matches.
 */
export function isYearEndAccount(account: string, resultAccount: string): boolean {
  return account.startsWith('88') || account.startsWith('89') || account === resultAccount
}

/**
 * The resultatkonton, BAS classes 3-8: every account of the resultaträkning.
 * What a budget covers (accounted#134, P&L only) and what budget against
 * actual compares.
 */
// Defined beside the client-safe report ranges (../result-account-ranges.ts).
export { RESULTATKONTO_FIRST, RESULTATKONTO_LAST }

export function isResultatkonto(account: string): boolean {
  return ACCOUNT_NUMBER_RE.test(account) && account >= RESULTATKONTO_FIRST && account <= RESULTATKONTO_LAST
}

/**
 * BAS class 3, rörelsens intäkter: a budget sheet's sign is read from these
 * rows (revenue above zero means the sheet writes revenue positive).
 */
export function isRevenueAccount(account: string): boolean {
  return /^3\d{3}$/.test(account)
}

/** The resultatkonton the budget API's examples show: sales of services and rent. */
export const BUDGET_EXAMPLE_ACCOUNTS = { sales: '3010', rent: '5010' } as const
