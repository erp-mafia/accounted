/**
 * An account number as a list shows it beside a payment: enough of it to
 * recognise the account, the rest starred. Pure and without tables, so a page
 * that masks an account in the browser (an agent's staged payments on Att
 * göra) does not load the bank tables of bank-account.ts, which re-exports
 * maskPayeeAccount for the payment code.
 */
import { normalizeBankNumber } from '@/lib/bankgiro/domestic-account'

/**
 * The part of an employee's account that may be shown: the clearing number
 * and the last four digits of the account. A personkonto number is the
 * holder's personnummer, so nothing that leaves the payment file carries the
 * rest.
 */
export function payeeAccountEnding(
  clearing: string | null | undefined,
  account: string | null | undefined,
): { clearing: string; lastFour: string } {
  return { clearing: normalizeBankNumber(clearing), lastFour: normalizeBankNumber(account).slice(-4) }
}

/**
 * An employee's account as salary documents print it: payeeAccountEnding,
 * the rest starred ("8327-****1234", the payslip form).
 */
export function maskPayeeAccount(clearing: string | null | undefined, account: string | null | undefined): string {
  const ending = payeeAccountEnding(clearing, account)
  return `${ending.clearing}-****${ending.lastFour}`
}

/** An IBAN's country and check digits plus the last four, the rest starred ("DE89 **** 3000"): enough to recognise the account. */
export function maskIban(iban: string): string {
  const compact = iban.replace(/\s/g, '')
  if (compact.length < 8) return compact ? '****' : ''
  return `${compact.slice(0, 4)} **** ${compact.slice(-4)}`
}
