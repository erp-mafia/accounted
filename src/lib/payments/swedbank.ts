/**
 * Swedbank's file service for pain.001: MIG 2.0, "Swedbank pain.001 ISO 2.0",
 * the service the internet bank validates uploaded files against. Here are
 * the identifiers and account forms it demands that no other bank's guide in
 * this repo shares, defined once for the supplier, tax-account and salary
 * files and for Settings, so the gate, the file and the settings row agree
 * on what a Swedbank company is.
 *
 * Source: Swedbank "Message Implementation Guide pain.001.001.03, Version
 * 2.0.0" (2026-03-09, published as preliminary), its Appendix v2.1.0
 * (2026-04-23) and the ISO 2.0 example files (transfer, salary), all on
 * swedbank.se under Betala via fil, MIG. 2.0 pays to bank accounts only
 * (swedbankIso2PaysPayee, crm#1156).
 *
 * One file cannot satisfy both services (crm#1117), so a company that has
 * saved its ISO 1.0 agreement number (06<orgnr>Bnnn, swedbankIso1AgreementId)
 * gets MIG 1.0's form for supplier and tax payments: Swedbank's MIG page lists
 * "Leverantörsbetalningar" and "Bank/Plusgiro betalningar" under 1.0. Such a
 * file debits the company bankgiro for both (debitedBankgiro). Salaries are
 * listed under 2.0 only and never take the 1.0 form.
 *
 * Also here: the clearing a bank API payment to a Swedbank account needs
 * from the bank it leaves (swedbankClearingMissesFifthDigit), asked when the
 * payment is prepared (bankPaymentAccountProblem) and again at its signing.
 */

import { accountLongerThanBankUses } from '@/lib/bankgiro/account-number'
import { luhnCheckDigit, luhnValidate } from '@/lib/bankgiro/luhn'
import {
  checkEmployeeAccountChecksum,
  isValidClearing,
  normalizeBankNumber,
  payeeAccountParts,
  payeeAccountProblem,
  resolveDomesticBankAccount,
  settingsBankBic,
  type PayeeAccountProblem,
} from '@/lib/payments/bank-account'

/** The only DbtrAgt BIC MIG 2.0 allows besides NOTPROVIDED. */
export const SWEDBANK_BIC = 'SWEDSESS'

/**
 * Whether a BIC names Swedbank, read as its bank part: whitespace removed,
 * upper case, first 8 characters, so 'swedsess' and 'SWEDSESSXXX' match.
 */
export function isSwedbankBic(bic: string | null | undefined): boolean {
  return (bic ?? '').replace(/\s/g, '').toUpperCase().slice(0, 8) === SWEDBANK_BIC
}

/**
 * The paying banks that take a Swedbank account with all five digits of its
 * clearing number. Swedbank, "5-siffriga clearingnummer som börjar på siffran
 * 8" (swedbank.se, read 2026-12-01): "Clearingnumret är de 5 första
 * siffrorna", and from Handelsbanken, Nordea, SEB and Länsförsäkringar
 * "Ange hela det 5-siffriga clearingnumret och därefter kontonummer". From
 * Swedbank itself: "Börjar clearingnumret med en 8 ska du ange fem siffror"
 * (swedbank.se, Överföringar, read 2026-12-17). Danske Bank takes the first
 * four; a bank the pages do not name is not judged.
 */
const PAYERS_NEEDING_FIVE_CLEARING_DIGITS: ReadonlySet<string> = new Set(['HANDSESS', 'NDEASESS', 'ESSESESS', 'ELLFSESS', SWEDBANK_BIC])

/**
 * Whether a Swedbank account is written without the fifth digit of its
 * clearing number: the clearing starts with 8 and has four digits.
 *
 * Not when the account already leads with the fifth digit: "8327-9
 * 123456789" read from free text or an import is stored as clearing 8327 and
 * account 9123456789, and reaches the bank whole. The fifth digit is read as
 * the mod 10 check digit of the first four, as swedbankCreditorAccount derives
 * it. One account in ten starts with that digit on its own, and the bank then
 * reads it as the clearing's: the account's own mod 10 check digit tells them
 * apart. An account that passes it as it stands, and not without its first
 * digit, is read as whole, with the fifth digit missing. An 8xxx account has a
 * check digit only "som regel" (Bankgirot), so that reading can be wrong for
 * one without: whoever is told is asked to check the account number too.
 * When neither reading passes, nothing is said.
 */
export function swedbankFifthDigitMissing(clearingInput: string | null | undefined, accountInput: string | null | undefined): boolean {
  const pair = fourDigitSwedbankPair(clearingInput, accountInput)
  if (!pair) return false
  if (!pair.account.startsWith(pair.fifthDigit)) return true
  return luhnValidate(pair.account) && !luhnValidate(pair.account.slice(1))
}

/**
 * Whether a Swedbank account stored with a four-digit clearing could be two
 * accounts: it starts with the clearing's fifth digit, which is then either
 * that digit or the account's own first one. The check digit is no proof of
 * which, since not every 8xxx account has one (swedbankFifthDigitMissing), so
 * a file that must write one of the two leaves the payee out. Never for a
 * fifth digit of 0: zero fill makes both one account.
 */
export function swedbankFifthDigitUnclear(clearingInput: string | null | undefined, accountInput: string | null | undefined): boolean {
  const pair = fourDigitSwedbankPair(clearingInput, accountInput)
  return pair !== null && pair.fifthDigit !== '0' && pair.account.startsWith(pair.fifthDigit)
}

/** An 8xxx account stored with a four-digit clearing, and the fifth digit that clearing lacks; null for any other pair. */
function fourDigitSwedbankPair(
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
): { account: string; fifthDigit: string } | null {
  const clearing = normalizeBankNumber(clearingInput)
  if (clearing.length !== 4 || !clearing.startsWith('8') || !isValidClearing(clearing)) return null
  // The account as every rail resolves it: one typed with the clearing in front loses the repeat.
  const resolved = resolveDomesticBankAccount(clearing, accountInput)
  const account = resolved.ok ? resolved.account : normalizeBankNumber(accountInput)
  return { account, fifthDigit: String(luhnCheckDigit(clearing)) }
}

/**
 * Whether a bank API payment from the bank `payerBic` names would reach a
 * Swedbank account without the fifth clearing digit that bank needs.
 * Handelsbanken refused such a payment as an invalid account, Swedbank at the
 * start of the signing without a reason; the same accounts with all five
 * digits went through.
 */
export function swedbankClearingMissesFifthDigit(
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
  payerBic: string | null | undefined,
): boolean {
  const payer = (payerBic ?? '').replace(/\s/g, '').toUpperCase().slice(0, 8)
  return PAYERS_NEEDING_FIVE_CLEARING_DIGITS.has(payer) && swedbankFifthDigitMissing(clearingInput, accountInput)
}

/**
 * Whether an account has more digits than its bank's accounts have, read as
 * every rail resolves it: one typed with the clearing in front is judged
 * without the repeat. Nordea refused salaries to an account at Handelsbanken
 * with a tenth digit, a zero in front of the nine, as an invalid account.
 */
export function payeeAccountTooLong(clearingInput: string | null | undefined, accountInput: string | null | undefined): boolean {
  const resolved = resolveDomesticBankAccount(clearingInput, accountInput)
  return resolved.ok && accountLongerThanBankUses(resolved.clearing, resolved.account)
}

/**
 * What an employee form says of an account it saves as it stands: the missing
 * fifth digit and a digit too many first, for the check digit is judged once
 * the number is whole.
 */
export function employeeAccountWarning(
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
): 'fifth_digit' | 'too_long' | 'checksum' | null {
  if (swedbankFifthDigitMissing(clearingInput, accountInput)) return 'fifth_digit'
  if (payeeAccountTooLong(clearingInput, accountInput)) return 'too_long'
  return checkEmployeeAccountChecksum(clearingInput, accountInput) === 'invalid' ? 'checksum' : null
}

/**
 * Why the bank `payerBic` names would not pay an account, known when the
 * payment is prepared: the account itself (payeeAccountProblem), more digits
 * than the payee's bank uses, or the clearing digit the paying bank needs. The
 * signing asks for the length and that digit once more, for payments prepared
 * before and for those to a supplier. A payment file is held to neither.
 */
export function bankPaymentAccountProblem(
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
  payerBic: string | null | undefined,
): PayeeAccountProblem | null {
  const problem = payeeAccountProblem(clearingInput, accountInput)
  if (problem) return problem
  if (payeeAccountTooLong(clearingInput, accountInput)) return 'account_too_long'
  return swedbankClearingMissesFifthDigit(clearingInput, accountInput, payerBic) ? 'clearing_fifth_digit' : null
}

/**
 * Whether the company's bank resolves to Swedbank by the chain the payment
 * files use: the saved BIC, else the clearing number, else the bank name.
 * The savings banks (clearing 8xxx) resolve to SWEDSESS as well: they run on
 * Swedbank's file service.
 */
export function isSwedbankCompany(settings: Parameters<typeof settingsBankBic>[0]): boolean {
  return isSwedbankBic(settingsBankBic(settings))
}

export interface SwedbankFileIds {
  /** GrpHdr/InitgPty/Id/OrgId/Othr/Id with SchmeNm/Cd BANK: nnnnnnnnnORInnnn. */
  signerId: string
  /** PmtInf/Dbtr/Id/OrgId/Othr/Id with SchmeNm/Cd BANK: nnnnnnnnnCPOnnnn. */
  corporatePayId: string
}

/** MIG 2.0: "Swedbank SignerID format : nnnnnnnnnORInnnn (E.g. 123456789ORI0001)". */
export const SWEDBANK_SIGNER_ID_PATTERN = /^\d{9}ORI\d{4}$/

/** MIG 2.0: "Swedbank Corporate Pay ID format: nnnnnnnnnCPOnnnn (E.g. 123456789CPO0001)". */
export const SWEDBANK_CORPORATE_PAY_ID_PATTERN = /^\d{9}CPO\d{4}$/

/**
 * The agreement number of Swedbank's ISO 20022 1.0 file service, which the
 * bank hands a company for "Filöverföring via internetbanken": "06", the
 * 10-digit organisationsnummer, then B001 (payments) or R001 (reporting), 16
 * characters (MIG 1.0's nnnnnnnnnnnnAnnn). It has a field of its own
 * (swedbank_iso1_agreement_id), so both 2.0 id fields refuse it by name
 * instead of as a wrong format: Swedbank tells the customer to enter it in the
 * business system (agent feedback seq 2321961).
 */
export const SWEDBANK_ISO1_AGREEMENT_PATTERN = /^06\d{10}[BR]\d{3}$/

/** The payment agreement alone, the number a payment file names: 06 + organisationsnummer + B001. */
export const SWEDBANK_ISO1_PAYMENT_AGREEMENT_PATTERN = /^06\d{10}B\d{3}$/

/** The reporting agreement the bank hands out beside it, refused by name: it pays nothing. */
export const SWEDBANK_ISO1_REPORTING_AGREEMENT_PATTERN = /^06\d{10}R\d{3}$/

/** An id as typed, spaces and hyphens removed, upper case: "123456789-ori-0001" is "123456789ORI0001". */
export function normalizeSwedbankId(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase()
}

export type SwedbankFileIdsResolution = { ok: true; ids: SwedbankFileIds | null } | { ok: false }

/**
 * The Swedbank ids a payment file for this debtor carries: null for every
 * other bank, both ids for Swedbank, or not ok when the debtor is Swedbank
 * and either id is missing, because Swedbank refuses such a file at upload
 * ("Aktivt id för fullmaktshavare saknas").
 */
export function resolveSwedbankFileIds(
  bic: string | null | undefined,
  settings:
    | { swedbank_signer_id?: string | null; swedbank_corporate_pay_id?: string | null }
    | null
    | undefined,
): SwedbankFileIdsResolution {
  if (!isSwedbankBic(bic)) return { ok: true, ids: null }
  const signerId = settings?.swedbank_signer_id?.trim()
  const corporatePayId = settings?.swedbank_corporate_pay_id?.trim()
  if (!signerId || !corporatePayId) return { ok: false }
  return { ok: true, ids: { signerId, corporatePayId } }
}

/**
 * The ISO 1.0 payment agreement number a supplier or tax file for this debtor
 * is made under, or null: another bank, or none saved, and the file then takes
 * the 2.0 form (resolveSwedbankFileIds). Saving the number is the company's
 * statement of which agreement it uploads under, so it wins over 2.0 ids saved
 * beside it, which the salary file still reads. One issued to another
 * organisationsnummer than the file's (`orgNumber`, ten digits) counts as not
 * saved: the save refuses it, and a number changed since must not go to the bank.
 */
export function swedbankIso1AgreementId(
  bic: string | null | undefined,
  settings: { swedbank_iso1_agreement_id?: string | null } | null | undefined,
  orgNumber: string,
): string | null {
  const agreementId = settings?.swedbank_iso1_agreement_id?.trim()
  if (!agreementId || !isSwedbankBic(bic)) return null
  return agreementId.slice(2, 12) === orgNumber ? agreementId : null
}

/**
 * Whether Swedbank's ISO 2.0 file service pays to a payee of this type: a
 * bank account only, never a bankgiro or plusgiro number (crm#1156).
 *
 * Swedbank's MIG page (swedbank.se, Betala via fil, MIG) lists what each
 * service offers. 2.0: "Överföringar mellan egna konton eller till andra
 * konton" and "Löneutbetalningar". 1.0: "Leverantörsbetalningar" and
 * "Bank/Plusgiro betalningar". Swedbank's support, on a supplier payment file
 * a customer uploaded under an ISO 2.0 agreement for utbetalningar: payments
 * to bankgiro are not allowed in that ISO 2.0 utbetalning, "only BBAN to BBAN
 * or IBAN to IBAN". The preliminary MIG 2.0 and its Appendix v2.1.0 already
 * describe alias payees (BGNR, PGNR) and supplier payments for a later
 * iteration of the service; the file generator keeps that form, and this is
 * the one place to open when Swedbank lists them under 2.0.
 */
export function swedbankIso2PaysPayee(payeeType: 'bankgiro' | 'plusgiro' | 'bank_account'): boolean {
  return payeeType === 'bank_account'
}

/**
 * Creditor routing for a domestic bank account in a Swedbank ISO 2.0 file
 * (Appendix, Payee Account Identification):
 *
 *  - A 4-digit clearing keeps the separate form, Option 2: CdtrAgt MmbId
 *    CCCC, CdtrAcct BBAN the account without the clearing.
 *  - A clearing starting with 8 (Swedbank and the savings banks) "must always
 *    be stated" as MmbId 8CCCC and BBAN 8CCCC + zero fill + account, always
 *    15 digits. A clearing stored with four digits gets its fifth, the mod 10
 *    check digit of the first four, the way the invoice QR derives it.
 *
 * Throws PayeeAccountError (naming the payee) for an account no file can
 * carry, exactly as payeeAccountParts does for the other banks.
 */
export function swedbankCreditorAccount(
  payeeName: string,
  clearingInput: string | null | undefined,
  accountInput: string | null | undefined,
): { memberId: string; accountId: string } {
  const { clearing4, accountDigits } = payeeAccountParts(payeeName, clearingInput, accountInput)
  if (!clearing4.startsWith('8')) return { memberId: clearing4, accountId: accountDigits }
  const clearing = normalizeBankNumber(clearingInput)
  // The resolver carries a 5-digit clearing's last digit in front of the account.
  const account = clearing.length === 5 ? accountDigits.slice(1) : accountDigits
  const clearing5 = clearing.length === 5 ? clearing : `${clearing4}${luhnCheckDigit(clearing4)}`
  return { memberId: clearing5, accountId: `${clearing5}${account.padStart(10, '0')}` }
}
