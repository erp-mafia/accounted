/**
 * An invoice or a receipt whose payment is booked already: the bank row that
 * paid it is on a posted verifikat, booked without any underlag. The
 * document is that booking's missing underlag, so the Inkorg asks to put it
 * there ("Ser redan betald ut", under Koppla) instead of asking who paid it
 * or how the invoice is paid, which would book the purchase a second time.
 *
 * A booked row is never a bank-match proposal (lib/documents/inbox-bank-match.ts
 * proposes open rows only); this is the other half. A document has a booked
 * payment when:
 *   - it is still waiting for its first answer (needs_action), and is an
 *     invoice or a receipt with a total and a date (./pairs.ts purchaseFacts);
 *   - exactly one booked bank row pays it (paysPurchase), going out, dated
 *     from BOOKED_PAYMENT_DAYS_BEFORE days before the document to
 *     BOOKED_PAYMENT_DAYS_AFTER days after it (after its due date when it
 *     has one): the total to the öre in the row's own currency, or, for a
 *     document in another currency paid from a kronor account, its kronor
 *     value within the converted-amount tolerance the bank matchers use
 *     (lib/documents/core-receipt-matcher.ts amountAgreesForMatch) and a row
 *     that names its seller or the card it was paid with. A converted amount
 *     alone is never enough: a card issuer's rate sits a few per cent from
 *     Riksbanken's, so several rows of one subscription fit the same total;
 *   - no other such document points at that same row: two documents for one
 *     payment is a question for a person, not a proposal.
 * The read (lib/operations/inbox-booked-payments.ts) gives only rows whose
 * verifikat is posted, holds no document and lies in an open period, so the
 * one answer, matching the document to the row, puts it on that verifikat.
 *
 * Pure: no client, no I/O, no React.
 */
import { isKronorCurrency, resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import { addDaysIso } from '@/lib/dates/iso'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'
import { itemStage, type StageFields } from '@/lib/documents/inbox-item-state'
import { amountAgreesForMatch, calculateMerchantSimilarity, NAME_AGREEMENT } from '@/lib/documents/core-receipt-matcher'
import { cardEvidence } from '@/lib/documents/bank-match/card-token'
import { equalOre } from '@/lib/money'
import type { InvoiceExtractionResult } from '@/types'
import { purchaseFacts, type PairableItem } from './pairs'

/** Days before the document's own date a card payment may be dated. */
export const BOOKED_PAYMENT_DAYS_BEFORE = 3
/** Days after the document's date (its due date, for an invoice) the payment may come. */
export const BOOKED_PAYMENT_DAYS_AFTER = 45

/** The booked bank row an open document looks like the missing underlag of. */
export interface BookedPayment {
  transaction_id: string
  journal_entry_id: string
  /** The verifikat's label (A123), when it has one. */
  voucher: string | null
  date: string
  /** As the bank row carries it: signed, a payment below zero. */
  amount: number
  currency: string
}

/** A bank row's money and words, as far as telling whether it paid a purchase reads them. */
export interface PaymentRowFacts {
  date: string
  /** Signed: a payment below zero. */
  amount: number
  currency: string | null
  amount_sek?: number | null
  exchange_rate?: number | null
  /** The amount in the currency the purchase was made in, when the bank gives it. */
  instructed_amount?: number | null
  instructed_currency?: string | null
  merchant_name?: string | null
  description?: string | null
  original_description?: string | null
}

/** A booked bank row as the read gives it: posted, no underlag, open period. */
export interface BookedPaymentRow extends PaymentRowFacts {
  id: string
  journal_entry_id: string
  voucher: string | null
}

export type BookedPaymentItem = StageFields &
  Pick<PairableItem, 'kind_hint' | 'extracted_data'> & {
    id: string
  }

/** Where a document's payment may be found: its total, its currency and the days, or null for one that cannot have one. */
export interface PaymentWindow {
  total: number
  /** Upper-case, SEK when the reading names none. */
  currency: string
  from: string
  to: string
}

/**
 * The total and the days a document's booked payment may lie in, or null:
 * not waiting for its first answer, not an invoice or a receipt, or no total
 * or no date read.
 */
export function paymentWindow(item: BookedPaymentItem): PaymentWindow | null {
  if (itemStage(item) !== 'needs_action') return null
  const facts = purchaseFacts(item)
  if (!facts || !facts.date) return null
  const due = ((item.extracted_data ?? null) as InvoiceExtractionResult | null)?.invoice?.dueDate
  const dueDate = typeof due === 'string' && ISO_DATE_RE.test(due.slice(0, 10)) ? due.slice(0, 10) : null
  const last = dueDate && dueDate > facts.date ? dueDate : facts.date
  return {
    total: facts.total,
    currency: facts.currency,
    from: addDaysIso(facts.date, -BOOKED_PAYMENT_DAYS_BEFORE),
    to: addDaysIso(last, BOOKED_PAYMENT_DAYS_AFTER),
  }
}

/** What a purchase says about the payment that settles it, as paysPurchase compares a bank row with it. */
export interface PurchaseAmount {
  /** The total, a magnitude, in `currency`. */
  total: number
  /** Upper-case. */
  currency: string
  /** The total in kronor at Riksbanken's rate on the document's date; the total itself in kronor; null when no rate could be had. */
  totalSek: number | null
}

/** How a row's amount agrees with a purchase: to the öre in one currency, through kronor within the tolerance, or not at all. */
export type AmountAgreement = 'exact' | 'converted' | null

/** The row's own texts, the merchant first. */
export function paymentRowTexts(row: PaymentRowFacts): string[] {
  return [row.merchant_name, row.description, row.original_description].filter((t): t is string => typeof t === 'string' && t.trim() !== '')
}

/**
 * Whether the row's amount is the purchase's: the total to the öre in the
 * row's currency, or in the purchase's currency when the bank gives the
 * amount the purchase was made in (instructed_amount); otherwise, for a
 * purchase in another currency than the row's, its kronor value within the
 * bank matchers' converted-amount tolerance (amountAgreesForMatch). A kronor
 * purchase is paid in kronor to the öre: never through a rate.
 */
export function paymentAmountAgrees(purchase: PurchaseAmount, row: PaymentRowFacts): AmountAgreement {
  const rowCurrency = (row.currency ?? 'SEK').toUpperCase()
  const magnitude = Math.abs(Number(row.amount))
  if (rowCurrency === purchase.currency || (isKronorCurrency(rowCurrency) && isKronorCurrency(purchase.currency))) {
    return equalOre(magnitude, purchase.total) ? 'exact' : null
  }
  const instructed = (row.instructed_currency ?? '').toUpperCase()
  if (instructed === purchase.currency && row.instructed_amount != null) {
    return equalOre(Math.abs(Number(row.instructed_amount)), purchase.total) ? 'exact' : null
  }
  if (isKronorCurrency(purchase.currency) || purchase.totalSek == null) return null
  const rowSek = resolveSekAmountOrNull(Number(row.amount), row.amount_sek ?? null, rowCurrency, row.exchange_rate ?? null)
  if (rowSek == null) return null
  return amountAgreesForMatch(purchase.total, purchase.currency, purchase.totalSek, Number(row.amount), rowCurrency, rowSek) === true
    ? 'converted'
    : null
}

/** What the row's words say about the purchase: it names the seller (NAME_AGREEMENT), and what it says about the card. */
export function paymentRowNames(
  row: PaymentRowFacts,
  names: readonly string[],
  card: string | null,
): { seller: boolean; card: ReturnType<typeof cardEvidence> } {
  const texts = paymentRowTexts(row)
  return {
    seller: names.some((name) => texts.some((t) => calculateMerchantSimilarity(name, t) >= NAME_AGREEMENT)),
    card: cardEvidence(card, texts),
  }
}

/** A document as the pairing reads it: its days and total, its kronor value, and what a row may name it by. */
export interface BookedPaymentDocument {
  id: string
  window: PaymentWindow
  /** The total in kronor (PurchaseAmount.totalSek); absent counts as no rate. */
  totalSek?: number | null
  /** The seller as read: a converted amount needs the row to name it, or the card. */
  names?: readonly string[]
  /** The card the purchase was paid with, when it is one of the company's own. */
  card?: string | null
}

/**
 * The row paid the purchase: money out, inside the days, the amount to the
 * öre in one currency, or a converted amount on a row that names the seller
 * or the card. A row naming another card paid something else.
 */
export function paysPurchase(row: PaymentRowFacts, document: BookedPaymentDocument): boolean {
  const { window } = document
  if (!(row.amount < 0) || row.date < window.from || row.date > window.to) return false
  const agreement = paymentAmountAgrees({ total: window.total, currency: window.currency, totalSek: document.totalSek ?? null }, row)
  if (agreement === null) return false
  const named = paymentRowNames(row, document.names ?? [], document.card ?? null)
  if (named.card === 'contradicts') return false
  return agreement === 'exact' || named.seller || named.card === 'agrees'
}

/**
 * The booked payment of each document that has exactly one, and whose row no
 * other document claims. Documents without a window, or with none or several
 * rows, are absent.
 */
export function pairBookedPayments(
  documents: readonly BookedPaymentDocument[],
  rows: readonly BookedPaymentRow[],
): Map<string, BookedPayment> {
  const only = new Map<string, BookedPaymentRow>()
  const claims = new Map<string, number>()
  for (const document of documents) {
    const { id } = document
    const fits = rows.filter((row) => paysPurchase(row, document))
    for (const row of fits) claims.set(row.id, (claims.get(row.id) ?? 0) + 1)
    if (fits.length === 1) only.set(id, fits[0])
  }
  const out = new Map<string, BookedPayment>()
  for (const [id, row] of only) {
    if ((claims.get(row.id) ?? 0) !== 1) continue
    out.set(id, {
      transaction_id: row.id,
      journal_entry_id: row.journal_entry_id,
      voucher: row.voucher,
      date: row.date,
      amount: row.amount,
      currency: (row.currency ?? 'SEK').toUpperCase(),
    })
  }
  return out
}
