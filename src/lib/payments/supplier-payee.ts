/**
 * Payee and payment-reference resolution for supplier payment files.
 *
 * A payee is the routing target a payment instruction addresses. Suppliers
 * store their payment details across five columns of mixed quality
 * (bankgiro, plusgiro, structured clearing_number + account_number, and the
 * legacy free-text bank_account); this module is the single place that turns
 * them into a validated, discriminated payee or an explicit failure. Nothing
 * downstream may guess: an ambiguous digit blob must become 'payee_invalid',
 * never a payment to the wrong account.
 *
 * Priority mirrors the suppliers list page (bankgiro before plusgiro before
 * bank account) minus IBAN, which v1 does not pay to (SEK domestic only).
 */

import { luhnValidate, validateBankgiroNumber, validatePlusgiroNumber, validateOcrReference } from '@/lib/bankgiro/luhn'
import { normalizeIban } from '@/lib/cash-accounts/ledger-slots'
import { isValidClearing, normalizeBankNumber, resolveDomesticBankAccount } from '@/lib/payments/bank-account'
import { isValidBic, isValidIban } from '@/lib/payments/payment-details'

export type SupplierPayee =
  | { type: 'bankgiro'; bankgiro: string }
  | { type: 'plusgiro'; plusgiro: string }
  | { type: 'bank_account'; clearing: string; account: string }

export type PayeeResolution =
  | { ok: true; payee: SupplierPayee }
  | { ok: false; reason: 'payee_missing' | 'payee_invalid' }

export interface SupplierPayeeSource {
  bankgiro: string | null
  plusgiro: string | null
  bank_account: string | null
  clearing_number?: string | null
  account_number?: string | null
}

/**
 * Free-text bank_account values are accepted only when they carry an explicit
 * clearing/account separator: "8327-9 123456789", "3300-1234567". A bare digit
 * blob cannot be split safely (is 83279123456789 clearing 8327 or 8327-9?),
 * so it resolves to payee_invalid.
 */
export const FREE_TEXT_BANK_ACCOUNT = /^(\d{4}|8\d{4})[-\s]+([\d\s-]{5,15})$/

/**
 * A supplier's bank account as the clearing and account fields the supplier
 * form shows and payments read, for the imports: a provider's register
 * (arcim-migration) and a supplier file. Neither writes the free-text
 * bank_account, which the form does not show. An account typed with its
 * clearing number in front is split after it. "8327-9 123 456 789" has a
 * clearing number of five digits when the fifth is the check digit of the
 * first four; kept in front of the account, that digit has to be told from
 * the account's own later (swedbankFifthDigitMissing). A clearing number
 * without an account names no account and is left out.
 */
export function supplierBankAccount(source: { bankAccount?: string | null; clearingNumber?: string | null }): {
  clearing_number: string | null
  account_number: string | null
} {
  const account = source.bankAccount?.trim()
  if (!account) return { clearing_number: null, account_number: null }
  const clearing = source.clearingNumber?.trim()
  if (clearing) return { clearing_number: clearing, account_number: account }
  const typed = FREE_TEXT_BANK_ACCOUNT.exec(account)
  if (!typed) return { clearing_number: null, account_number: account }
  const [first, ...rest] = account.split(/\s+/)
  const five = normalizeBankNumber(first)
  return rest.length > 0 && five.length === 5 && isValidClearing(five) && luhnValidate(five)
    ? { clearing_number: first, account_number: rest.join(' ') }
    : { clearing_number: typed[1], account_number: typed[2].trim() }
}

function digits(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '')
}

/**
 * Resolve the payee a supplier payment should be routed to, or an explicit
 * failure. A present-but-invalid value in a higher-priority field fails the
 * resolution rather than falling through: silently paying a supplier's
 * plusgiro because its bankgiro has a typo hides the typo forever.
 */
export function resolveSupplierPayee(supplier: SupplierPayeeSource): PayeeResolution {
  if (supplier.bankgiro?.trim()) {
    if (!validateBankgiroNumber(supplier.bankgiro)) return { ok: false, reason: 'payee_invalid' }
    return { ok: true, payee: { type: 'bankgiro', bankgiro: digits(supplier.bankgiro) } }
  }

  if (supplier.plusgiro?.trim()) {
    if (!validatePlusgiroNumber(supplier.plusgiro)) return { ok: false, reason: 'payee_invalid' }
    return { ok: true, payee: { type: 'plusgiro', plusgiro: digits(supplier.plusgiro) } }
  }

  const clearing = digits(supplier.clearing_number)
  const account = digits(supplier.account_number)
  if (clearing || account) {
    // The same definition the pain.001 generator resolves the payee with, so a
    // payee accepted here is one the file can carry. Asked of the fields as
    // written: a letter among the digits is refused, never dropped.
    if (!resolveDomesticBankAccount(supplier.clearing_number, supplier.account_number).ok) {
      return { ok: false, reason: 'payee_invalid' }
    }
    return { ok: true, payee: { type: 'bank_account', clearing, account } }
  }

  const freeText = supplier.bank_account?.trim()
  if (freeText) {
    const match = FREE_TEXT_BANK_ACCOUNT.exec(freeText)
    if (!match) return { ok: false, reason: 'payee_invalid' }
    const ftClearing = match[1]
    const ftAccount = digits(match[2])
    if (!resolveDomesticBankAccount(ftClearing, ftAccount).ok) {
      return { ok: false, reason: 'payee_invalid' }
    }
    return { ok: true, payee: { type: 'bank_account', clearing: ftClearing, account: ftAccount } }
  }

  return { ok: false, reason: 'payee_missing' }
}

/**
 * What a payment abroad needs of the supplier card: the account (an IBAN
 * outside Sweden), its bank (BIC and name) and the supplier's postal address,
 * all of which the provider's cross-border product requires.
 */
export interface ForeignPayeeSource {
  iban: string | null
  bic?: string | null
  bank_name?: string | null
  address_line1?: string | null
  address_line2?: string | null
  postal_code?: string | null
  city?: string | null
  /** ISO 3166 alpha-2; a legacy card may hold a country name, which does not count. */
  country?: string | null
}

export interface ForeignPayee {
  iban: string
  bic: string
  bankName: string
  address: { street: string; postalCode: string; city: string; country: string }
}

/** The parts of the supplier card a payment abroad still lacks. */
export type ForeignPayeeGap = 'iban' | 'bic' | 'bank_name' | 'address'

export type ForeignPayeeResolution = { ok: true; payee: ForeignPayee } | { ok: false; reason: 'payee_abroad_incomplete'; missing: ForeignPayeeGap[] }

/** A card field as one line of text: trimmed, inner whitespace collapsed. */
function cardText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * The payee of a payment abroad from the supplier card, or what is missing.
 * The IBAN must be valid and not Swedish (a Swedish account is paid in
 * kronor), the BIC valid, and the bank name and a whole postal address
 * (street, postal code, city, ISO country) present. Nothing is guessed.
 */
export function resolveForeignPayee(supplier: ForeignPayeeSource): ForeignPayeeResolution {
  const missing: ForeignPayeeGap[] = []
  const iban = normalizeIban(supplier.iban)
  if (!iban || !isValidIban(iban) || iban.startsWith('SE')) missing.push('iban')
  const bic = cardText(supplier.bic).replace(/\s/g, '').toUpperCase()
  if (!isValidBic(bic)) missing.push('bic')
  const bankName = cardText(supplier.bank_name)
  if (!bankName) missing.push('bank_name')
  const street = [cardText(supplier.address_line1), cardText(supplier.address_line2)].filter(Boolean).join(', ')
  const postalCode = cardText(supplier.postal_code)
  const city = cardText(supplier.city)
  const country = cardText(supplier.country).toUpperCase()
  if (!street || !postalCode || !city || !/^[A-Z]{2}$/.test(country)) missing.push('address')
  if (missing.length > 0 || !iban) return { ok: false, reason: 'payee_abroad_incomplete', missing }
  return { ok: true, payee: { iban, bic, bankName, address: { street, postalCode, city, country } } }
}

/** The longest message a payment abroad carries to the payee (the provider's unstructured remittance). */
export const FOREIGN_MESSAGE_MAX = 140

/** The shortest one: the provider refuses a payment abroad with fewer characters (FORMAT_ERROR). A payment at home has no such limit. */
export const FOREIGN_MESSAGE_MIN = 6

/**
 * The message a payment abroad carries: the invoice's payment reference as
 * the supplier wrote it (an RF creditor reference, or their own), else the
 * supplier's invoice number; trimmed, at most FOREIGN_MESSAGE_MAX
 * characters. One shorter than FOREIGN_MESSAGE_MIN is named as the invoice
 * it pays, in English for a payee abroad: "Invoice 12345". A Swedish OCR has
 * no meaning abroad, so nothing is checked against Luhn. Empty when the
 * invoice states neither.
 */
export function foreignPaymentMessage(invoice: PaymentReferenceSource): string {
  const text = [...(cardText(invoice.payment_reference) || cardText(invoice.supplier_invoice_number)).normalize('NFC')]
  if (text.length > 0 && text.length < FOREIGN_MESSAGE_MIN) return `Invoice ${text.join('')}`
  return text.slice(0, FOREIGN_MESSAGE_MAX).join('').trimEnd()
}

/** A foreign payee for previews: the IBAN in groups of four and the BIC. */
export function formatForeignPayeeLabel(payee: Pick<ForeignPayee, 'iban' | 'bic'>): string {
  return `${payee.iban.replace(/(.{4})/g, '$1 ').trim()} (${payee.bic})`
}

/** Human-readable payee label for previews and batch views: "BG 5050-1055". */
export function formatPayeeLabel(payee: SupplierPayee): string {
  switch (payee.type) {
    case 'bankgiro': {
      const bg = payee.bankgiro
      return `BG ${bg.slice(0, bg.length - 4)}-${bg.slice(-4)}`
    }
    case 'plusgiro': {
      const pg = payee.plusgiro
      return `PG ${pg.slice(0, pg.length - 1)}-${pg.slice(-1)}`
    }
    case 'bank_account':
      return `${payee.clearing} ${payee.account}`
  }
}

export type PaymentReference =
  | { type: 'ocr'; value: string }
  | { type: 'invoice_number'; value: string }

export interface PaymentReferenceSource {
  payment_reference: string | null
  supplier_invoice_number: string | null
}

/**
 * The receiver-side giro message field is 25 positions. The payment file cuts
 * its unstructured remittance (Ustrd) to it, and Open Payments' swedish-giro
 * product takes a message (invoiceRef) of 1 to 25 characters and refuses a
 * longer one before the bank sees it (REFERENCE_INVALID, crm#1875).
 */
export const GIRO_MESSAGE_MAX = 25

/**
 * A free-text payment message as a giro takes it: composed (NFC, so an "ö"
 * written as "o" plus a mark counts as one character and is never split),
 * trimmed, then the first GIRO_MESSAGE_MAX characters (code points, the unit
 * the provider counts), without a trailing space left by the cut. Empty when
 * nothing is left. Every payee gets the same cut, as the payment file always
 * gave its Ustrd.
 */
export function giroMessage(value: string): string {
  return [...value.normalize('NFC').trim()].slice(0, GIRO_MESSAGE_MAX).join('').trimEnd()
}

/**
 * The reference the receiver uses to match the payment to the invoice.
 *
 * A Luhn-valid payment_reference is a real OCR number and rides the structured
 * rail (pain.001 CdtrRefInf SCOR). A payment_reference that fails the check
 * goes as it is written, as a plain message: it is what the invoice asks the
 * payer to quote (a factoring company's own reference often has no OCR check
 * digit), whereas a structured SCOR reference that fails the receiver's OCR
 * check can bounce the whole payment. Callers surface it as a warning
 * (ocrInvalid), so a mistyped OCR still gets noticed and fixed. Without a
 * payment_reference the message is the supplier's invoice number. A message
 * is cut to the giro message field (giroMessage), so every rail sends, stores
 * and shows the same text. Its type stays 'invoice_number', the name the
 * payment file and the API give a reference that is not an OCR.
 *
 * An invoice with neither a payment_reference nor the supplier's number
 * (crm#1039) resolves to no reference at all: there is nothing the receiver
 * could match the payment to, and the payment file never carries an empty
 * message. The batch leaves such an invoice out (reference_missing).
 */
export function resolvePaymentReference(invoice: PaymentReferenceSource): {
  reference: PaymentReference | null
  ocrInvalid: boolean
} {
  const raw = invoice.payment_reference?.trim()
  if (raw) {
    const ocr = digits(raw)
    if (validateOcrReference(ocr)) {
      return { reference: { type: 'ocr', value: ocr }, ocrInvalid: false }
    }
    return { reference: { type: 'invoice_number', value: giroMessage(raw) }, ocrInvalid: true }
  }
  const number = giroMessage(invoice.supplier_invoice_number ?? '')
  return { reference: number ? { type: 'invoice_number', value: number } : null, ocrInvalid: false }
}
