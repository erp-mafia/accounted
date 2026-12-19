import { supportedK10Years } from '../owner-tax/k10-parameters'

/**
 * The inkomstår whose owner filings are due: last year in January, while KU31
 * (dividends) and KU20 (interest to owners) for it are due by 31 January;
 * this year from February. One rule for the pages that work per inkomstår:
 * Kapitalhändelser opens KU31 on it, Ägarskatt och närstående opens on it.
 * `today` is the Stockholm date (todayIsoStockholm). Pure, safe in the browser.
 */
export function incomeYearToFile(today: string): number {
  const year = Number(today.slice(0, 4))
  return today.slice(5, 7) === '01' ? year - 1 : year
}

/**
 * The inkomstår Ägarskatt och närstående opens on: the year to file, unless it
 * has no K10 underlag yet (its inkomstbasbelopp and statslåneränta are not in
 * Accounted) while an earlier year has one: then the latest such year.
 */
export function ownerTaxOpeningYear(today: string): number {
  const year = incomeYearToFile(today)
  const supported = supportedK10Years()
  if (supported.includes(year)) return year
  const earlier = supported.filter((y) => y < year)
  return earlier.length > 0 ? Math.max(...earlier) : year
}

/**
 * The KU31 inkomstår of a dividend: the year of its payment_date, the day it
 * could be disposed of, whenever the money left. Skatteverket, KU31:
 * "Skyldighet att redovisa utdelning på KU31 följer normalt det år som
 * utdelningen ska beskattas hos mottagaren", which is when it "kan
 * disponeras" (IL 42 kap. 12 §).
 */
export function ku31IncomeYear(paymentDate: string): number {
  return Number(paymentDate.slice(0, 4))
}

/**
 * The inkomstår of a payment day when its KU31 was due already: a year before
 * the one to file (incomeYearToFile). Null for any other day, and for one
 * still being typed.
 */
export function ku31YearAlreadyDue(paymentDate: string, today: string): number | null {
  if (paymentDate < '2000-01-01') return null
  const year = ku31IncomeYear(paymentDate)
  return year < incomeYearToFile(today) ? year : null
}

/**
 * The payment day of a dividend already paid out in the ledger when none is
 * given: the stämma's decision day (Skatteverket, KU31: "För kupongbolag är
 * utdelningen disponibel på bolagsstämmodagen om inget annat har
 * beslutats"), else the payout's own day. Never after the payout: a decision
 * day typed with the wrong year is then refused as later than the payment day
 * (recordLedgerDividend) instead of taking the dividend to that year's KU31.
 */
export function ledgerPaymentDay(decidedOn: string | null | undefined, payoutDay: string): string {
  if (!decidedOn) return payoutDay
  return payoutDay && payoutDay < decidedOn ? payoutDay : decidedOn
}
