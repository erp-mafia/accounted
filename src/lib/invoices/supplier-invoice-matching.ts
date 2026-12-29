/**
 * Supplier Invoice Matching: which unpaid supplier invoice an expense
 * transaction pays.
 *
 * 4-pass matching algorithm (ordered by confidence):
 * 1. Payment reference/OCR exact match → 0.98
 * 2. Exact amount + bankgiro/plusgiro match → 0.92
 * 3. Exact amount + payment date within [invoice_date − 5, due_date + 5] → 0.85
 * 4. Fuzzy amount (±5) + supplier name in description → 0.70
 *
 * A row paid to another OCR number than the invoice's (isAnotherOcr) meets
 * none of passes 2-4: the amount and the giro of a monthly invoice are those
 * of the next one too, and the OCR number says which of them was paid.
 *
 * What a match does is the callers' (supplier-invoice-ingest-matcher.ts,
 * supplier-invoice-handler.ts): every match is written as a suggestion,
 * potential_supplier_invoice_id, which a person confirms through the match
 * route, and that confirmation books the payment. Nothing here books. At
 * 0.85 and above the ingest matcher also claims the invoice for the batch
 * and keeps the mapping rule off the row; below it the hint is tentative.
 * The one exception is booked by the ingest matcher, not decided here: for
 * a company on SUPPLIER_PAYMENT_AUTO_BOOK_COMPANY_IDS, a Pass 1 match whose
 * OCR number names exactly one open invoice, for exactly what is left on it
 * in the same currency (supplier-payment-auto-book.ts).
 *
 * The Pass-3 window spans the whole credit period (issue → due, ±5d) so an
 * early payment: common when a bank pays a Bankgiro the day the invoice lands,
 * weeks before the due date: still auto-matches.
 *
 * Every open invoice is scored, each at the strongest pass it meets, and the
 * strongest one is the answer. When the runner-up scores the same, and neither
 * a giro the row was paid to nor an OCR number in the bank text belongs to only
 * one of them, there is no answer:
 * which invoice the payment paid is the person's call, as for a customer
 * payment (offeredInvoiceMatch in invoice-matching.ts). The first invoice by id
 * was offered instead, whichever of them the payment paid, sometimes another
 * supplier's. The supplier's name in the bank text does not decide a tie: the
 * name reading (Pass 4) finds a name word inside any longer word.
 *
 * Amounts are only ever compared inside one currency (passes 2-4): same
 * currency → raw magnitudes, different currencies → both sides converted to SEK
 * from STORED values, and when either side has no stored conversion the invoice
 * is not offered at all. Comparing raw magnitudes across currencies is what let
 * a 1000 EUR supplier invoice "exact match" a -1000 SEK bank debit at 0.85 on
 * every import. Pass 1 is deliberately exempt: an OCR/payment reference
 * identifies the invoice on its own, no amount is involved.
 */

import type { Transaction, SupplierInvoice } from '@/types'
import { isAnotherOcr } from '@/lib/bankgiro/luhn'
import { resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import { inCreditPeriod } from '@/lib/dates/debit-window'
import { roundOre } from '@/lib/money'
import { isMatchableSupplierInvoiceStatus } from '@/lib/bookkeeping/matchable-statuses'
import { counterpartyGiroDigits, giroKey, isOwnGiroSettlement } from '@/lib/transactions/giro-counterparty'
import { descriptionMentionsReference, normalizeOcrReference } from '@/lib/invariants/reference-number'

export interface SupplierInvoiceMatch {
  supplierInvoice: SupplierInvoice
  confidence: number
  matchMethod: 'payment_reference' | 'amount_bankgiro' | 'amount_date' | 'fuzzy_name'
}

/** One invoice's reading of the row: its strongest pass, and what tells it apart from an equal one. */
interface ScoredInvoice {
  match: SupplierInvoiceMatch
  /** The row was paid to a giro the invoice or its supplier card names. */
  paidToGiro: boolean
  /** The invoice's OCR number stands in the bank text: many banks print it there and leave the reference empty. */
  ocrInText: boolean
}

/**
 * Currency codes compare case-insensitively, and a missing code means SEK:
 * `transactions.currency` is nullable (DEFAULT 'SEK') while
 * `supplier_invoices.currency` is NOT NULL DEFAULT 'SEK', so a legacy bank row
 * with a NULL currency must still count as kronor and keep matching.
 */
function normalizeCurrency(code: string | null | undefined): string {
  return (code || 'SEK').toUpperCase()
}

/**
 * The invoice's stored SEK conversion scaled down to the part that is still
 * unpaid. `total_sek` covers the whole invoice at the rate booked on
 * registration, while `remaining_amount` is in the invoice currency, so a
 * partially paid invoice needs the same proportion of the SEK total. Same
 * pro-rating as the customer-side twin in `invoice-matching.ts`.
 *
 * Returns null when there is nothing to pro-rate; the caller then falls back to
 * the invoice's stored `exchange_rate` (the same rate `match_batch_allocate`
 * books the payment with) and otherwise treats the invoice as not comparable.
 */
function remainingTotalSek(invoice: SupplierInvoice, remaining: number): number | null {
  if (invoice.total_sek == null || !invoice.total) return null
  return roundOre((remaining / invoice.total) * invoice.total_sek)
}

/**
 * Express the transaction amount and the invoice's remaining amount in one
 * shared unit, or return null when no such unit can be established.
 *
 * Both values come back as positive magnitudes: a bank expense row is negative
 * while an invoice total is positive. Mirrors
 * `lib/documents/core-receipt-matcher.ts#amountVarianceForMatch`.
 */
function comparableAmounts(
  transaction: Transaction,
  invoice: SupplierInvoice,
  remaining: number
): { txValue: number; invoiceValue: number } | null {
  const txCurrency = normalizeCurrency(transaction.currency)
  const invoiceCurrency = normalizeCurrency(invoice.currency)

  // Same currency → raw magnitudes. Most reliable, needs no rate, and it is the
  // only path a SEK-only company ever takes.
  if (txCurrency === invoiceCurrency) {
    return { txValue: Math.abs(transaction.amount), invoiceValue: Math.abs(remaining) }
  }

  // Different currencies → compare in SEK, but only from stored conversions.
  const txSek = resolveSekAmountOrNull(transaction.amount, transaction.amount_sek, txCurrency, transaction.exchange_rate)
  if (txSek === null) return null

  const invoiceSek = resolveSekAmountOrNull(remaining, remainingTotalSek(invoice, remaining), invoiceCurrency, invoice.exchange_rate)
  if (invoiceSek === null) return null

  return { txValue: Math.abs(txSek), invoiceValue: Math.abs(invoiceSek) }
}

/**
 * The row was paid to a giro the invoice or its supplier card names: the
 * card's bankgiro or plusgiro in the bank text, or the row's counterparty
 * giro as the shared reading sees it (the bank's counterparty account or a
 * formatted or padded BG/PG number, which the digit substring misses:
 * "BG 123-4567") against the card's and the invoice's stated giro. Never
 * Bankgirot's own-giro settlement (`txGiros` null): the number it prints is
 * the company's own, even when a supplier card wrongly carries it.
 */
function paidToInvoiceGiro(transaction: Transaction, invoice: SupplierInvoice, txGiros: readonly string[] | null): boolean {
  if (txGiros === null) return false
  const supplierBg = invoice.supplier?.bankgiro
  const supplierPg = invoice.supplier?.plusgiro
  if (descriptionMentionsReference(transaction.description, normalizeOcrReference(supplierBg))) return true
  if (descriptionMentionsReference(transaction.description, normalizeOcrReference(supplierPg))) return true
  return [supplierBg, supplierPg, invoice.payee_bankgiro, invoice.payee_plusgiro]
    .map(giroKey)
    .some((giro) => giro !== '' && txGiros.includes(giro))
}

/** A significant word (three letters or more) of the supplier's name stands in the bank text. */
function namesInvoiceSupplier(transaction: Transaction, invoice: SupplierInvoice): boolean {
  const supplierName = invoice.supplier?.name
  if (!supplierName) return false
  const txDesc = (transaction.description || '').toLowerCase()
  return supplierName
    .toLowerCase()
    .replace(/[^\w\såäöé]/g, '')
    .split(/\s+/)
    .filter((w) => w.length >= 3)
    .some((word) => txDesc.includes(word))
}

/**
 * Pass 1's reading: the row's reference and the invoice's payment reference
 * (its OCR number) carry the same digits. No amount is involved: the
 * reference identifies the invoice on its own.
 */
export function paysByReference(
  reference: string | null | undefined,
  invoice: Pick<SupplierInvoice, 'payment_reference'>,
): boolean {
  const txRef = normalizeOcrReference(reference)
  const invRef = normalizeOcrReference(invoice.payment_reference)
  return txRef !== '' && invRef !== '' && txRef === invRef
}

/** Digits an OCR number needs to be looked for in a text: four are also a year or a card's last digits. */
const OCR_IN_TEXT_MIN_DIGITS = 5

/** The invoice's payment reference stands whole in the bank text. */
function ocrInBankText(transaction: Transaction, invoice: SupplierInvoice): boolean {
  const ocr = normalizeOcrReference(invoice.payment_reference)
  return ocr.length >= OCR_IN_TEXT_MIN_DIGITS && [transaction.description, transaction.original_description].some((text) => descriptionMentionsReference(text, ocr))
}

/** The strongest pass one invoice meets for the row, or null when it meets none. */
function scoreInvoice(transaction: Transaction, invoice: SupplierInvoice, txGiros: readonly string[] | null): ScoredInvoice | null {
  // Only match against invoices that can take a payment, with a remainder
  if (!isMatchableSupplierInvoiceStatus(invoice.status)) return null
  const remaining = invoice.remaining_amount ?? invoice.total
  if (remaining <= 0) return null

  const scored = (confidence: number, matchMethod: SupplierInvoiceMatch['matchMethod']): ScoredInvoice => ({
    match: { supplierInvoice: invoice, confidence, matchMethod },
    paidToGiro: paidToInvoiceGiro(transaction, invoice, txGiros),
    ocrInText: ocrInBankText(transaction, invoice),
  })

  // Pass 1: Payment reference/OCR exact match → 0.98
  if (paysByReference(transaction.reference, invoice)) return scored(0.98, 'payment_reference')

  // Paid to another OCR number: another invoice's payment, whatever else agrees.
  if (isAnotherOcr(transaction.reference, invoice.payment_reference)) return null

  // Passes 2-4 all compare amounts, so they need a common unit. No common
  // unit → this invoice is not a candidate at all: a foreign invoice with no
  // stored rate must never be offered as a confident match on the strength of
  // a raw number that happens to line up.
  const comparison = comparableAmounts(transaction, invoice, remaining)
  if (!comparison) return null
  const { txValue, invoiceValue } = comparison
  const amountMatch = Math.abs(txValue - invoiceValue) < 0.005

  // Pass 2: Exact amount + bankgiro/plusgiro match → 0.92
  if (amountMatch && paidToInvoiceGiro(transaction, invoice, txGiros)) return scored(0.92, 'amount_bankgiro')

  // Pass 3: Exact amount + payment date within the credit period → 0.85
  if (amountMatch && inCreditPeriod(transaction.date, invoice)) return scored(0.85, 'amount_date')

  // Pass 4: Fuzzy amount (±5) + supplier name in description → 0.70
  // Tolerance covers öresavrundning and minor fee differences. It is expressed
  // in whatever unit `comparableAmounts` settled on: SEK for the usual case
  // and for anything cross-currency, the shared currency when both sides
  // already agree on one.
  if (Math.abs(txValue - invoiceValue) <= 5.0 && namesInvoiceSupplier(transaction, invoice)) {
    return scored(0.7, 'fuzzy_name')
  }
  return null
}

/**
 * The order of two invoices for one row: the higher confidence first;
 * between equal scores, the one whose giro the row was paid to (two suppliers
 * can print the same OCR number; the payee giro says which of them was paid),
 * then the one whose OCR number stands in the bank text (two months of one
 * amount to one giro).
 * 0 when nothing tells them apart.
 */
function compareScored(a: ScoredInvoice, b: ScoredInvoice): number {
  return b.match.confidence - a.match.confidence || Number(b.paidToGiro) - Number(a.paidToGiro) || Number(b.ocrInText) - Number(a.ocrInText)
}

/**
 * Why one supplier invoice reads as this bank row's payment: the strongest
 * pass it meets (the same reading findSupplierInvoiceMatch gives every open
 * invoice), or null when it meets none. For saying beside a suggestion, or an
 * invoice the person picked, what the payment and the invoice share; it
 * decides nothing. Expects the invoice's `supplier` relation (name, giros).
 */
export function supplierInvoiceMatchReading(
  transaction: Transaction,
  invoice: SupplierInvoice,
): SupplierInvoiceMatch['matchMethod'] | null {
  const txGiros = isOwnGiroSettlement(transaction) ? null : counterpartyGiroDigits(transaction)
  return scoreInvoice(transaction, invoice, txGiros)?.match.matchMethod ?? null
}

/**
 * How far a bank row's claim to be a supplier invoice's payment can be
 * trusted, in the levels match on arrival names (lib/documents/inbox-bank-match.ts
 * BANK_MATCH_EVIDENCE_LEVELS), never a score. Strongest first.
 */
export const SUPPLIER_PAYMENT_LEVELS = ['exakt', 'stark', 'trolig'] as const
export type SupplierPaymentLevel = (typeof SUPPLIER_PAYMENT_LEVELS)[number]

/**
 * The level of a bank row as a supplier invoice's payment, read off the
 * matcher's own pass for the pair (supplierInvoiceMatchReading):
 *   exakt   the OCR names the invoice and the row pays what is left of it,
 *           to the öre in the invoice's currency;
 *   stark   what is left, to the öre, paid to the giro the invoice or its
 *           supplier names (amount_bankgiro);
 *   trolig  what is left, to the öre, inside the credit period
 *           (amount_date), or within five kronor with the supplier's name on
 *           the row (fuzzy_name).
 * Null when no pass holds, and for an OCR payment of another amount: a part
 * payment, or one with a fee, does not pay the invoice as it stands. The
 * level only says how sure; a person still confirms every pair. Expects the
 * invoice's `supplier` relation (name, giros).
 */
export function supplierInvoiceMatchLevel(transaction: Transaction, invoice: SupplierInvoice): SupplierPaymentLevel | null {
  switch (supplierInvoiceMatchReading(transaction, invoice)) {
    case 'payment_reference': {
      const remaining = invoice.remaining_amount ?? invoice.total
      const sameCurrency = normalizeCurrency(transaction.currency) === normalizeCurrency(invoice.currency)
      return sameCurrency && Math.abs(Math.abs(transaction.amount) - Math.abs(remaining)) < 0.005 ? 'exakt' : null
    }
    case 'amount_bankgiro':
      return 'stark'
    case 'amount_date':
    case 'fuzzy_name':
      return 'trolig'
    default:
      return null
  }
}

/**
 * The supplier invoice an expense transaction pays: the strongest match over
 * every open invoice, or null when none matches or the strongest two tie
 * (nothing in the row tells them apart, so which one it paid is the person's
 * call). Expects invoices to have the `supplier` relation populated (for
 * name/bankgiro matching). Only matches against invoices that can take a
 * payment (isMatchableSupplierInvoiceStatus) with remaining_amount > 0.
 */
export function findSupplierInvoiceMatch(
  transaction: Transaction,
  unpaidInvoices: SupplierInvoice[]
): SupplierInvoiceMatch | null {
  if (unpaidInvoices.length === 0) return null

  // Only match expense transactions
  const txAmount = Math.abs(transaction.amount)
  if (txAmount === 0) return null

  // The giro numbers the row names its payee by; null for Bankgirot's
  // settlement through the company's own giro, which names no payee.
  const txGiros = isOwnGiroSettlement(transaction) ? null : counterpartyGiroDigits(transaction)
  const scored = unpaidInvoices
    .map((invoice) => scoreInvoice(transaction, invoice, txGiros))
    .filter((reading): reading is ScoredInvoice => reading !== null)
    .sort(compareScored)
  const [best, runnerUp] = scored
  if (!best || (runnerUp && compareScored(best, runnerUp) === 0)) return null
  return best.match
}
