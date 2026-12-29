/**
 * An open receipt or invoice whose purchase a posted verifikat books already,
 * by hand or by a connected card service, with nothing in the Inkorg tying
 * the two together. The document names the purchase; the verifikat says it is
 * booked. The Inkorg then asks whether that is the one ("Ser redan bokförd
 * ut", ./decision.ts purchase_on_entry) before anybody books it a second time.
 *
 * The other comparisons see other items of the Inkorg (./same-purchase.ts),
 * booked bank rows (./booked-payment.ts) and the exact same file
 * (./same-file.ts). This one reads the verifikat themselves:
 *   - number: the verifikat's text, or a line's, names the document's number
 *     as a whole number (lib/invariants/reference-number.ts), and either a
 *     line carries its total or its net to the öre, or the text names its
 *     seller and the verifikat is large enough to hold it. A month's card
 *     purchases on one verifikat name each receipt on its own line, so the
 *     total need not stand on any line; a reminder fee that names the invoice
 *     is too small to be it. A number that reads as a date names nothing;
 *   - seller_amount: the verifikat's text names the seller, a credit line is
 *     the total to the öre, and it is dated within SELLER_AMOUNT_DAYS of the
 *     document. The window is short on purpose: a subscription costs the same
 *     every month, and last month's receipt is not this month's booking.
 *     Kronor only: a foreign purchase is booked at a rate the document does
 *     not show.
 *
 * A verifikat for the document's total whose own underlag reads as another
 * document (another number, or another date) books that one, whatever tied it.
 *
 * Only a verifikat that books a purchase counts (lib/bookkeeping/
 * purchase-list.ts purchaseOf): never a sale, a payment of a debt, a storno or
 * a refund. Exactly one has to fit; with several, a person knows and this does
 * not. It is a proposal: nothing is linked or removed until the person answers.
 *
 * Pure: no client, no I/O. The read is lib/operations/inbox-purchase-on-entry.ts.
 */
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { purchaseOf, type PurchaseEntry, type PurchaseEntryLine } from '@/lib/bookkeeping/purchase-list'
import { daysBetweenIso } from '@/lib/dates/iso'
import { calculateMerchantSimilarity, NAME_AGREEMENT, normalizeForMatch } from '@/lib/documents/core-receipt-matcher'
import { isOwnIssuedInvoice } from '@/lib/documents/inbox-kind'
import { normaliseInvoiceNumber } from '@/lib/documents/same-invoice-reading'
import { purchaseFingerprint, type PurchaseSource } from '@/lib/documents/same-purchase-reading'
import { descriptionMentionsReference, referencePattern } from '@/lib/invariants/reference-number'
import { equalOre, roundOre } from '@/lib/money'
import type { InvoiceExtractionResult } from '@/types'

/** Days either side of the document's date a verifikat found by its text may be dated: a card bill or a late payment. */
export const NUMBER_DAYS = 120
/** Days either side of the document's date a verifikat found by seller and amount may be dated: shorter than any month. */
export const SELLER_AMOUNT_DAYS = 7
/** A shorter number stands in too many texts to name a document. */
const MIN_NUMBER_LENGTH = 4
/** A shorter name is part of too many words to name a seller. */
const MIN_NAME_LENGTH = 3
/** A year, a month or a day ("2026-11", "20261125"): verifikat texts are full of them. */
const READS_AS_DATE = /^(?:19|20)\d{2}(?:([-/.]?)(?:0[1-9]|1[0-2])(?:\1(?:0[1-9]|[12]\d|3[01]))?)?$/

/** A line written by hand can list a month of purchases. */
const TEXT_SHOWN = 90
/** Of that, what is kept before the number or the seller when they stand further in. */
const TEXT_BEFORE = 20

/** What tied the document to the verifikat. */
export type PurchaseOnEntryBasis = 'number' | 'seller_amount'

/** The verifikat an open document's purchase looks booked on. */
export interface PurchaseOnEntry {
  journal_entry_id: string
  /** As the verifikat list shows it ("A158"). */
  voucher: string
  date: string
  basis: PurchaseOnEntryBasis
  /** The text on the verifikat that named the number or the seller, cut to TEXT_SHOWN around it: what the person judges by. */
  text: string
  /** A line carries the document's amount. False when only the number and the seller tie them: looking comes first. */
  amount_agrees: boolean
  /** The verifikat books this purchase alone and holds an underlag: the document here may be a copy of it. */
  has_underlag: boolean
  /** Whether the document can be added to it: not in a locked period, nor when a reversed or cancelled verifikat keeps the document (a link never moves). */
  attach: 'ok' | 'locked' | 'held'
}

/** What is looked for among the verifikat. */
export interface PurchaseToFind {
  total: number
  /** The amount before VAT, when it was read. */
  net: number | null
  kronor: boolean
  number: string | null
  seller: string | null
  date: string
}

/** What a verifikat's underlag was read as. */
export interface UnderlagReading {
  number: string | null
  date: string | null
}

/** A posted verifikat as the comparison reads it. */
export interface EntryToCompare extends Omit<PurchaseEntry, 'lines'> {
  lines: ReadonlyArray<PurchaseEntryLine & { line_description: string | null }>
  underlag: readonly UnderlagReading[]
}

/** The purchase to look for, or null: no invoice or receipt, the company's own invoice, or nothing to find it by. */
export function purchaseToFind(item: Pick<PurchaseSource, 'kind_hint' | 'extracted_data'>): PurchaseToFind | null {
  const data = (item.extracted_data ?? null) as InvoiceExtractionResult | null
  const print = purchaseFingerprint(item)
  if (!data || !print?.date || print.total <= 0 || isOwnIssuedInvoice(data)) return null
  const seller = data.supplier?.name?.trim() || null
  if (!seller && !print.number) return null
  const net = data.totals?.subtotal
  return {
    total: print.total,
    net: typeof net === 'number' && net > 0 ? net : null,
    kronor: isKronorCurrency(print.currency),
    number: print.number,
    seller,
    date: print.date,
  }
}

/** The number to search the verifikat's texts for, or null when it is too short, or too like a date, to name a document. */
export function searchableNumber(purchase: PurchaseToFind): string | null {
  const { number } = purchase
  return number && number.length >= MIN_NUMBER_LENGTH && !READS_AS_DATE.test(number) ? number : null
}

/** A name whole, and apart at its parentheses: "Accounted (Arcim Technology AB)" is known by either. */
function names(text: string): string[] {
  return [...new Set([text, ...text.split(/[()]/)])].filter((name) => normalizeForMatch(name).length >= MIN_NAME_LENGTH)
}

/** The text, or TEXT_SHOWN of it that holds what named the document. `place` says where in the text that stands, -1 when it cannot. */
function shown(text: string, place: (folded: string) => number): string {
  const folded = text.replace(/\s+/g, ' ').trim()
  if (folded.length <= TEXT_SHOWN) return folded
  const at = place(folded)
  // From a whole word, so an amount before it is never cut to another one.
  const start = at > TEXT_SHOWN / 2 ? Math.min(folded.indexOf(' ', at - TEXT_BEFORE) + 1 || at, at) : 0
  const end = start + TEXT_SHOWN
  return `${start > 0 ? '…' : ''}${folded.slice(start, end).trimEnd()}${end < folded.length ? '…' : ''}`
}

const placeOfNumber = (number: string) => (folded: string) => {
  const pattern = referencePattern(number)
  return pattern ? folded.search(new RegExp(pattern, 'i')) : -1
}

/** Where the first word of one of the seller's names stands, compared as namesOneSeller compares it. */
const placeOfSeller = (seller: string | null) => (folded: string) => {
  const firstWords = names(seller ?? '').map((name) => normalizeForMatch(name).split(' ')[0])
  const words = folded.split(' ')
  const found = words.findIndex((word) => firstWords.some((first) => normalizeForMatch(word).includes(first)))
  return found < 0 ? -1 : words.slice(0, found).join(' ').length
}

function textsOf(entry: EntryToCompare): string[] {
  return [entry.description, ...entry.lines.map((line) => line.line_description)].filter((text): text is string => !!text?.trim())
}

/**
 * The text names this seller, by the matchers' own scale and by the name's
 * first word: "Adobe" is Adobe Systems Software Ireland, "Parkering" could be
 * any garage and not Stockholm Parkering.
 */
function namesOneSeller(text: string, seller: string): boolean {
  const [firstWord] = normalizeForMatch(seller).split(' ')
  return normalizeForMatch(text).includes(firstWord) && calculateMerchantSimilarity(seller, text) >= NAME_AGREEMENT
}

/** The verifikat's text that names the seller, or undefined. */
function sellerText(entry: EntryToCompare, seller: string | null): string | undefined {
  if (!seller) return undefined
  const sellers = names(seller)
  return textsOf(entry).find((text) => names(text).some((part) => sellers.some((name) => namesOneSeller(part, name))))
}

const carries = (amount: number | string | null, wanted: number | null): boolean => wanted !== null && equalOre(Number(amount ?? 0), wanted)

/**
 * Every reading of the verifikat's underlag is another document's. The number
 * decides where both have one, but only for dates within the week: a customer
 * number read as the invoice number stands on every month's bill.
 */
function holdsAnotherDocument(entry: EntryToCompare, purchase: PurchaseToFind): boolean {
  const read = entry.underlag.filter((one) => one.number || one.date)
  const isThis = (one: UnderlagReading) => {
    const number = normaliseInvoiceNumber(one.number)
    const date = one.date?.slice(0, 10) ?? null
    if (!number || !purchase.number) return date === purchase.date
    return number === purchase.number && (!date || Math.abs(daysBetweenIso(purchase.date, date)) <= SELLER_AMOUNT_DAYS)
  }
  return read.length > 0 && !read.some(isThis)
}

/** The verifikat found, before its period and the document's own link are read. */
export type FoundPurchaseEntry = Pick<PurchaseOnEntry, 'basis' | 'text' | 'amount_agrees' | 'has_underlag'> & { entry: EntryToCompare }

/** The one verifikat that books the purchase already, by the rule above; null with none, or with several. */
export function findPurchaseOnEntry(purchase: PurchaseToFind, entries: readonly EntryToCompare[]): FoundPurchaseEntry | null {
  const number = searchableNumber(purchase)
  const byNumber: FoundPurchaseEntry[] = []
  const bySeller: FoundPurchaseEntry[] = []
  for (const entry of entries) {
    const row = purchaseOf(entry)
    if (!row || row.amount <= 0) continue
    // The verifikat is this one purchase, as far as its amount says.
    const alone = purchase.kronor && equalOre(row.amount, purchase.total)
    if (alone && holdsAnotherDocument(entry, purchase)) continue
    const has_underlag = alone && entry.underlag.length > 0

    const numberText = number ? textsOf(entry).find((text) => descriptionMentionsReference(text, number)) : undefined
    const seller = sellerText(entry, purchase.seller)
    if (number && numberText) {
      const amount_agrees =
        purchase.kronor &&
        entry.lines.some((line) => carries(line.debit_amount, purchase.total) || carries(line.credit_amount, purchase.total) || carries(line.debit_amount, purchase.net))
      const canHoldIt = !purchase.kronor || roundOre(row.amount - purchase.total) >= 0
      if (amount_agrees || (seller && canHoldIt)) byNumber.push({ entry, basis: 'number', text: shown(numberText, placeOfNumber(number)), amount_agrees, has_underlag })
    }
    if (
      seller &&
      purchase.kronor &&
      Math.abs(daysBetweenIso(purchase.date, entry.entry_date)) <= SELLER_AMOUNT_DAYS &&
      entry.lines.some((line) => carries(line.credit_amount, purchase.total))
    ) {
      bySeller.push({ entry, basis: 'seller_amount', text: shown(seller, placeOfSeller(purchase.seller)), amount_agrees: true, has_underlag })
    }
  }
  const found = byNumber.length > 0 ? byNumber : bySeller
  return found.length === 1 ? found[0] : null
}
