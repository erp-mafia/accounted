/**
 * A purchase paid with one of the company's own cards: the company's account
 * paid it, so the Inkorg never asks who paid. It asks which bank row did.
 *
 * "The company's own card" has one definition: a card number the company has
 * registered, or one its own bank rows print as a card
 * (lib/documents/bank-match/known-cards.ts readKnownCards). A read number of
 * any other card (a private card, or a misread digit) is not the company's,
 * and "Vem betalade?" stays the question for it.
 *
 * The candidates are the company's bank rows that could be the card
 * purchase, booked or not:
 *   - money out, dated in a card purchase's days: five days before the
 *     document to the receipt matcher's ten after
 *     (lib/documents/bank-match/facts.ts paymentWindow, a receipt's), since
 *     a card purchase settles days after it is made;
 *   - the amount (./booked-payment.ts paymentAmountAgrees): to the öre in one
 *     currency, or, for a purchase in another currency, its kronor value at
 *     Riksbanken's rate on its date within the bank matchers' converted-amount
 *     tolerance (a card issuer's rate sits a point or a few from Riksbanken's);
 *   - nothing on the row naming another card;
 *   - open (nothing books, links or suggests it,
 *     lib/documents/inbox-bank-match.ts searchOpenBankRowsByAmount), or booked
 *     on a posted verifikat without underlag in an open period
 *     (lib/operations/inbox-booked-payments.ts readBookedRowsWithoutUnderlag),
 *     where the document is the missing underlag.
 *
 * The answer:
 *   - one: exactly one candidate, which agrees on more than a converted
 *     amount (the amount to the öre, or the row names the seller or the
 *     card), and no other such purchase has it among its candidates: the
 *     Inkorg proposes it (an open row is linked, a booked one gets the
 *     document as its underlag);
 *   - several: otherwise, when there is any: "Någon av dessa?" lists them,
 *     those naming the seller or the card first, then those agreeing on more
 *     than a converted amount, then the nearest the document's date, at most
 *     MAX_CARD_PAYMENT_ROWS, each one press away;
 *   - none: no row yet. The Inkorg says the company card paid it and offers
 *     the row picker, the person's other answers one click away.
 *
 * Pure: no client, no I/O. The read is lib/operations/inbox-card-payments.ts.
 */
import { paymentWindow as bankMatchWindow } from '@/lib/documents/bank-match/facts'
import { daysBetweenIso } from '@/lib/dates/iso'
import { paymentAmountAgrees, paymentRowNames, paymentRowTexts, type PaymentRowFacts } from './booked-payment'

/** Rows "Någon av dessa?" lists at most; any other row is one pick away in the row picker. */
export const MAX_CARD_PAYMENT_ROWS = 5

/** A bank row as the read gives it. */
export interface CardPaymentRow extends PaymentRowFacts {
  id: string
  /** The posted verifikat the row is booked on, without underlag, in an open period; null for an open row. */
  booked: { journal_entry_id: string; voucher: string | null } | null
}

/** A purchase paid with a company card, as the candidates are read for it. */
export interface CardPaymentDocument {
  id: string
  /** The total, a magnitude, in `currency`. */
  total: number
  /** Upper-case. */
  currency: string
  /** The total in kronor at Riksbanken's rate on its date; itself in kronor; null when no rate could be had. */
  totalSek: number | null
  /** yyyy-MM-dd: the day the card paid. */
  date: string
  /** The seller as read. */
  names: readonly string[]
  /** The company card's last four digits. */
  card: string
}

/** One bank row the purchase may have been paid by, as the Inkorg shows it. */
export interface CardPaymentCandidate {
  transaction_id: string
  date: string
  /** As the bank row carries it: signed, a payment below zero. */
  amount: number
  currency: string
  /** What the bank row says about the other party: its merchant, else its text. */
  counterparty: string | null
  /** The verifikat it is booked on without underlag; null for an open row. */
  journal_entry_id: string | null
  voucher: string | null
  /** More than a converted amount agrees: the amount to the öre, or the row names the seller or the card. */
  agrees: boolean
  /** The row names the seller (NAME_AGREEMENT). */
  seller_agrees: boolean
  /** The row prints the company card the purchase was paid with. */
  card_agrees: boolean
}

export type CardPayment =
  | { kind: 'one'; card: string; row: CardPaymentCandidate }
  | { kind: 'several'; card: string; rows: CardPaymentCandidate[] }
  | { kind: 'none'; card: string }

/** The days a card purchase's bank row may be dated: a receipt's payment window (five before to ten after). */
export function cardPaymentDays(date: string): { from: string; to: string } {
  const window = bankMatchWindow({
    kind: 'receipt',
    direction: 'out',
    amount: 0,
    currency: 'SEK',
    reference: null,
    bankgiro: null,
    plusgiro: null,
    supplierBankgiro: null,
    supplierPlusgiro: null,
    issueDate: date,
    dueDate: null,
    names: [],
    arrivedOn: date,
  })
  // A receipt always has a window: its date, or the day it arrived.
  return window ? { from: window.start, to: window.end } : { from: date, to: date }
}

interface Fit {
  candidate: CardPaymentCandidate
  /** Days from the document's date. */
  distance: number
}

/** The row as a candidate for the document, or null when it cannot be its card payment. */
function fit(document: CardPaymentDocument, row: CardPaymentRow): Fit | null {
  const days = cardPaymentDays(document.date)
  if (!(row.amount < 0) || row.date < days.from || row.date > days.to) return null
  const agreement = paymentAmountAgrees(document, row)
  if (agreement === null) return null
  const named = paymentRowNames(row, document.names, document.card)
  if (named.card === 'contradicts') return null
  const texts = paymentRowTexts(row)
  return {
    candidate: {
      transaction_id: row.id,
      date: row.date,
      amount: row.amount,
      currency: (row.currency ?? 'SEK').toUpperCase(),
      counterparty: row.merchant_name?.trim() || texts[0]?.trim() || null,
      journal_entry_id: row.booked?.journal_entry_id ?? null,
      voucher: row.booked?.voucher ?? null,
      agrees: agreement === 'exact' || named.seller || named.card === 'agrees',
      seller_agrees: named.seller,
      card_agrees: named.card === 'agrees',
    },
    distance: Math.abs(daysBetweenIso(document.date, row.date)),
  }
}

/** A row naming the seller or the card first, then one agreeing on more than a converted amount, then the nearest the date, then the earliest. */
function inOrder(a: Fit, b: Fit): number {
  const named = (f: Fit) => Number(f.candidate.seller_agrees || f.candidate.card_agrees)
  return (
    named(b) - named(a) ||
    Number(b.candidate.agrees) - Number(a.candidate.agrees) ||
    a.distance - b.distance ||
    a.candidate.date.localeCompare(b.candidate.date) ||
    a.candidate.transaction_id.localeCompare(b.candidate.transaction_id)
  )
}

/**
 * The answer for each document: one row proposed, several to pick from, or
 * none. A row is proposed to one document only: when another purchase has it
 * among its candidates, both are asked.
 */
export function pairCardPayments(
  documents: readonly CardPaymentDocument[],
  rows: readonly CardPaymentRow[],
): Map<string, CardPayment> {
  const fitsOf = new Map<string, Fit[]>()
  const claims = new Map<string, number>()
  for (const document of documents) {
    const fits = rows.map((row) => fit(document, row)).filter((f): f is Fit => f !== null).sort(inOrder)
    for (const f of fits) claims.set(f.candidate.transaction_id, (claims.get(f.candidate.transaction_id) ?? 0) + 1)
    fitsOf.set(document.id, fits)
  }
  const out = new Map<string, CardPayment>()
  for (const document of documents) {
    const fits = fitsOf.get(document.id) ?? []
    const [only] = fits
    if (fits.length === 0) {
      out.set(document.id, { kind: 'none', card: document.card })
    } else if (fits.length === 1 && only.candidate.agrees && claims.get(only.candidate.transaction_id) === 1) {
      out.set(document.id, { kind: 'one', card: document.card, row: only.candidate })
    } else {
      out.set(document.id, { kind: 'several', card: document.card, rows: fits.slice(0, MAX_CARD_PAYMENT_ROWS).map((f) => f.candidate) })
    }
  }
  return out
}
