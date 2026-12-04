/**
 * An account number as a list shows it beside a payment: enough of it to
 * recognise the account, the rest starred. Pure and without tables, so a page
 * that masks an account in the browser (an agent's staged payments on Att
 * göra) does not load the bank tables of bank-account.ts, which re-exports
 * maskPayeeAccount for the payment code.
 */
import { normalizeBankNumber } from '@/lib/bankgiro/domestic-account'

/**
 * An employee's account as salary documents print it: the clearing number and
 * the last four digits of the account, the rest starred ("8327-****1234", the
 * payslip form). A personkonto number is the holder's personnummer, so a list
 * that leaves the payment file never carries it in full.
 */
export function maskPayeeAccount(clearing: string | null | undefined, account: string | null | undefined): string {
  return `${normalizeBankNumber(clearing)}-****${normalizeBankNumber(account).slice(-4)}`
}

/** An IBAN's country and check digits plus the last four, the rest starred ("DE89 **** 3000"): enough to recognise the account. */
export function maskIban(iban: string): string {
  const compact = iban.replace(/\s/g, '')
  if (compact.length < 8) return compact ? '****' : ''
  return `${compact.slice(0, 4)} **** ${compact.slice(-4)}`
}
