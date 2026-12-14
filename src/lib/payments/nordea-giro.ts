/**
 * Which of a company's accounts at Nordea a bankgiro or plusgiro number can
 * be paid from through the bank API: its PlusGiro account, and no other. The
 * provider refuses the payment when it is created ("PlusGiro account must be
 * specified for DebtorAccount."), after the person has chosen the account,
 * approved and started to sign, so the rule is applied before that.
 *
 * Nordea's own API for companies says the same: the debtor account of a
 * Swedish BankGiro or PlusGiro payment is a PGNR, a PlusGiro number
 * ("Business Payments Domestic Transfer API v4",
 * documentation.nordeaopenbanking.com, read 2026-12-13). Its API for private
 * customers takes an ordinary account (BBAN_SE, IBAN) for the same payments,
 * so an owner's private agreement is not judged here.
 *
 * Which account is a PlusGiro account is read from the bank code of its IBAN,
 * the three digits after the check digits. Bankinfrastruktur, "IBAN och
 * svenskt nationellt kontonummer" (bankinfrastruktur.se, table of
 * 2026-11-26): 950 is Nordea (Plusgirot), clearing 9500-9549 and 9960-9969;
 * 300 is every other clearing range of Nordea.
 *
 * Only what is certain is refused beforehand (needsPlusgiroAccount): another
 * bank code at Nordea, or a connection that does not say business or private,
 * is let through. When the bank then refuses the payment for this, its own
 * words say so (saysPlusgiroAccountRequired).
 */

import { normalizeIban } from '@/lib/cash-accounts/ledger-slots'
import { isNordeaBic } from '@/lib/payments/nordea'

const ORDINARY_BANK_CODE = '300'
const PLUSGIRO_BANK_CODE = '950'

function bankCodeOf(iban: string | null | undefined): string | null {
  const normalized = normalizeIban(iban)
  return normalized?.startsWith('SE') && normalized.length === 24 ? normalized.slice(4, 7) : null
}

/** What the rule reads of the paying account: the debtor snapshot an order carries has it all. */
export interface GiroDebtor {
  iban?: string | null
  bic?: string | null
  /** 'business' or 'personal', as the bank was connected. */
  psu_type?: string | null
}

/**
 * Whether Nordea is certain to refuse a payment to this kind of payee
 * (payee_type) from this account: a giro number, from a company's account at
 * Nordea with the bank code of its ordinary accounts.
 */
export function needsPlusgiroAccount(payeeType: string, debtor: GiroDebtor | null): boolean {
  if (payeeType !== 'bankgiro' && payeeType !== 'plusgiro') return false
  return isNordeaBic(debtor?.bic) && debtor?.psu_type === 'business' && bankCodeOf(debtor.iban) === ORDINARY_BANK_CODE
}

/** The code a payment ends with when it is refused by this rule, here or by the bank. */
export const NORDEA_PLUSGIRO_ACCOUNT_REQUIRED = 'NORDEA_PLUSGIRO_ACCOUNT_REQUIRED'

/** Whether the provider's words for a refused create say the rule: they come under a code that says only FORMAT_ERROR. */
export function saysPlusgiroAccountRequired(detail: string): boolean {
  return /\bPlusGiro account must be specified\b/i.test(detail)
}

/**
 * The company's PlusGiro account at Nordea among its accounts: the one to pay
 * giro numbers from instead. The primary one when there are several, else the
 * first; null when none that can pay is connected.
 */
export function nordeaPlusgiroAccount<T extends { iban: string | null; payable: boolean; is_primary: boolean }>(accounts: readonly T[]): T | null {
  const plusgiro = accounts.filter((a) => a.payable && bankCodeOf(a.iban) === PLUSGIRO_BANK_CODE)
  return plusgiro.find((a) => a.is_primary) ?? plusgiro[0] ?? null
}

const RULE_SV = 'Via Accounted tar Nordea bara emot betalningar till bankgiro och plusgiro från företagets plusgirokonto.'
const RULE_EN = "Through Accounted, Nordea only accepts payments to bankgiro and plusgiro numbers from the company's PlusGiro account."

/**
 * Why a giro payment from the account chosen is refused, and what to do
 * instead: pay from the PlusGiro account, named as the dashboard names it
 * (payingAccountName), or connect it or pay in the bank's own app when there
 * is none to name. A payment already approved is cancelled first: it covers
 * its invoice until then.
 */
export function plusgiroAccountRequiredSv(accountName: string | null, approved = false): string {
  const instead = accountName
    ? `Betala från ${accountName} i stället.`
    : 'Koppla plusgirokontot under Inställningar → Kopplingar, eller betala i Nordeas egen app.'
  return `${RULE_SV} ${approved ? 'Avbryt betalningen först. ' : ''}${instead}`
}

export function plusgiroAccountRequiredEn(accountName: string | null, approved = false): string {
  const instead = accountName
    ? `Pay from ${accountName} instead.`
    : "Connect the PlusGiro account under Settings → Connections, or pay in Nordea's own app."
  return `${RULE_EN} ${approved ? 'Cancel the payment first. ' : ''}${instead}`
}
