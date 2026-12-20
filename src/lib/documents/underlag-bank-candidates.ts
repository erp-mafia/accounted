/**
 * Rank unbooked bank rows as the payment of one underlag (an inbox item's
 * extracted document): the one ranking behind both inbox surfaces that offer
 * a bank row for an underlag, the match picker ("Matcha mot transaktion") and
 * Bokför direkt, through useUnderlagBankCandidates.
 *
 * The score is lib/documents/core-receipt-matcher's: amount, date and the
 * supplier's name against the row's merchant/description. Amounts compare
 * currency-aware: same currency raw, otherwise through SEK (the row's stored
 * SEK value, the underlag's via the Riksbank rate the caller fetched). A
 * foreign underlag with no rate yet has no amount signal rather than a wrong
 * one (750 EUR is not 750 SEK). A document with no total (bankintyg, avtal)
 * scores against its closest prominent amount, discounted, so a printed
 * figure never presents as the certainty a real total gives.
 *
 * A date is not evidence on its own. A row the underlag says nothing else
 * about (no amount to compare, no supplier name agreeing) scores under the
 * "Möjlig match" tier however close its date, and a suggestion list leaves it
 * out (offeredBankRows): with no invoice date the date is measured from
 * today, so every recent row was close.
 *
 * No server-only imports: the client components import it.
 */
import {
  FALLBACK_CONFIDENCE_FACTOR,
  NAME_AGREEMENT,
  amountVarianceForMatch,
  bestProminentAmountVariance,
  calculateMatchConfidence,
  calculateMerchantSimilarity,
} from '@/lib/documents/core-receipt-matcher'
import { bookDirectDocumentCurrency } from '@/lib/bookkeeping/book-direct-prefill'
import { resolveSekAmount, sekOfForeign } from '@/lib/bookkeeping/currency-utils'
import { roundOre } from '@/lib/money'
import type { InvoiceExtractionResult } from '@/types'

/**
 * Date tolerance used only for RANKING (nothing is filtered by date). Far
 * wider than the receipt matcher's tight +-3 days, so a payment landing weeks
 * or months after the invoice still earns partial date credit and the true
 * match floats to the top, instead of every candidate collapsing to "Svag match".
 */
export const UNDERLAG_MATCH_DATE_TOLERANCE_DAYS = 120

/** From this confidence a row reads "Stark match". */
export const STRONG_MATCH_CONFIDENCE = 0.8
/** From this confidence a row reads "Möjlig match"; under it, "Svag match". */
export const POSSIBLE_MATCH_CONFIDENCE = 0.5

/**
 * The factor on the confidence of a row the underlag gives no evidence for:
 * it keeps the matcher's order among such rows and every one of them under
 * POSSIBLE_MATCH_CONFIDENCE.
 */
const WITHOUT_EVIDENCE_FACTOR = 0.49

/**
 * Feeds whose every row is the provider's own balance event, by
 * transactions.import_source, with the provider's name. The Stripe feed (the
 * extension's STRIPE_IMPORT_SOURCE; a test there keeps the two equal): a
 * sale, Stripe's fee on it, a refund to a buyer, a payout to the bank,
 * Stripe's own usage and tax fees. None pays another seller's invoice, so
 * such a row is a candidate only for a document the provider issued (its fee
 * invoice, a receipt). A payment feed ('payment_feed') is not one of them: a
 * card or payments provider pays other sellers from its balance, and its row
 * names what it settles (connect-contract paymentFeedTransactionSchema), so
 * its rows are judged on their own text like a bank row.
 */
export const PROVIDER_OWN_FEEDS: ReadonlyMap<string, string> = new Map([['stripe', 'Stripe']])

/** An unbooked bank row as /api/transactions?unmatched=true answers it. */
export interface UnbookedBankRow {
  id: string
  date: string
  description: string | null
  merchant_name?: string | null
  amount: number
  currency: string | null
  amount_sek?: number | null
  exchange_rate?: number | null
  /** The feed the row came from (transactions.import_source); see PROVIDER_OWN_FEEDS. */
  import_source?: string | null
}

/** What an underlag says about the payment it expects. */
export interface UnderlagPaymentFacts {
  /** The document total, or null when there is none or it is only a promoted prominent amount. */
  total: number | null
  /** The document currency, upper-case, SEK when absent. */
  currency: string
  /** The extracted invoice date when it parses. */
  invoiceDate: string | null
  supplier: string | null
  /** Printed amounts, used only when there is no total. */
  prominentAmounts: { amount: number; label: string | null }[]
  /**
   * Which way the money went: out for a purchase (an invoice, a receipt), in
   * for a credit note or a refund (a total below zero). Null when the
   * document says neither; then a row of either sign may be its payment.
   */
  direction: 'out' | 'in' | null
}

/**
 * Which way an underlag's money went, read off its extraction: out for a
 * purchase (a supplier invoice, a receipt), in for a credit note or a refund
 * (a total below zero). Null for any other document, which says neither.
 */
export function underlagPaymentDirection(extracted: InvoiceExtractionResult | null): UnderlagPaymentFacts['direction'] {
  const kind = extracted?.documentKind
  if (kind === 'credit_note') return 'in'
  if (kind !== 'supplier_invoice' && kind !== 'receipt') return null
  const total = extracted?.totals?.total
  return typeof total === 'number' && total < 0 ? 'in' : 'out'
}

/**
 * Whether a bank amount moved the way the underlag's money went: out is a
 * row below zero, in a row above it; a null direction takes either. The one
 * comparison every door that pairs an underlag with a bank row makes, so a
 * purchase receipt is never offered for a refund that came in, nor a refund
 * for the purchase it refunds (crm#1779).
 */
export function bankAmountGoesTheWay(amount: number, direction: UnderlagPaymentFacts['direction']): boolean {
  if (direction === null) return true
  return direction === 'out' ? amount < 0 : amount > 0
}

/**
 * The direction a door may hold a document to when it judges a pairing it
 * did not rank itself (the fit gate on a chosen pairing, the candidates an
 * agent is handed for one transaction): the document's own, but only when it
 * names its seller; null, either way, otherwise. The reading leaves the
 * company itself out as seller (extract-invoice-fields
 * stripOwnCompanyAsSupplier) and the inbox has no kind for a sales invoice,
 * so a nameless "supplier invoice" is as often the company's own invoice, paid
 * by money coming in: of the 83 agent attaches of an invoice or a receipt to
 * money in over the 30 days to 2026-11-11, 69 named no seller.
 */
export function directionWhenNamed(
  direction: UnderlagPaymentFacts['direction'],
  seller: string | null | undefined,
): UnderlagPaymentFacts['direction'] {
  return typeof seller === 'string' && seller.trim() !== '' ? direction : null
}

export function underlagPaymentFacts(extracted: InvoiceExtractionResult | null): UnderlagPaymentFacts {
  // A total promoted from the document's single prominent amount (totalSource
  // 'prominent') is fallback-grade evidence, not an invoice total: it scores
  // through the discounted fallback path. A user-edited total has the stamp
  // cleared and counts at full weight.
  const total = extracted?.totalSource === 'prominent' ? null : (extracted?.totals?.total ?? null)
  const rawDate = extracted?.invoice?.invoiceDate ?? null
  const invoiceDate = rawDate && !Number.isNaN(new Date(rawDate).getTime()) ? rawDate : null
  return {
    total,
    currency: bookDirectDocumentCurrency(extracted),
    invoiceDate,
    supplier: extracted?.supplier?.name ?? null,
    prominentAmounts:
      total == null
        ? (extracted?.prominentAmounts ?? []).filter((a) => Number.isFinite(a.amount) && a.amount !== 0)
        : [],
    direction: underlagPaymentDirection(extracted),
  }
}

/** The underlag total in kronor: itself on SEK, through the fetched rate otherwise, else null. */
export function underlagTotalSek(facts: UnderlagPaymentFacts, fxRate: number | null): number | null {
  if (facts.total == null) return null
  if (facts.currency === 'SEK') return facts.total
  if (fxRate != null) return sekOfForeign(facts.total, fxRate)
  return null
}

export interface RankedBankRow<T extends UnbookedBankRow = UnbookedBankRow> {
  row: T
  /** The row's currency, upper-case, SEK when absent. */
  currency: string
  /** SEK equivalent of a foreign row, for the "ca ... kr" hint; null on SEK rows. */
  amountSek: number | null
  confidence: number
  reasons: string[]
  /**
   * The underlag says more about the row than its date: an amount to compare
   * it on (a total or a printed amount), or the supplier's name agreeing with
   * the row's (on a provider's own feed, with the provider's). False for
   * every row of a provider's own feed whose provider is not the supplier.
   */
  evidence: boolean
}

/**
 * Rows with evidence first, then best match first. `today` anchors the date
 * score when the underlag has no date; no date reason is given then, since
 * nearness to today says nothing about the document. A row going the other
 * way (money in for a purchase, money out for a credit note) is not a
 * candidate at all.
 */
export function rankBankRowsForUnderlag<T extends UnbookedBankRow>(
  rows: readonly T[],
  facts: UnderlagPaymentFacts,
  fxRate: number | null,
  today: Date = new Date(),
): RankedBankRow<T>[] {
  const totalSek = underlagTotalSek(facts, fxRate)
  const anchor = facts.invoiceDate ? new Date(facts.invoiceDate) : today
  const ranked = rows.filter((row) => bankAmountGoesTheWay(row.amount, facts.direction)).map((row) => {
    const currency = (row.currency ?? 'SEK').toUpperCase()
    const rowSek =
      currency === 'SEK'
        ? row.amount
        : resolveSekAmount(row.amount, row.amount_sek ?? null, row.currency, row.exchange_rate ?? null)

    // Null when uncomparable: the matcher then drops the amount signal.
    let amountVariance = amountVarianceForMatch(facts.total, facts.currency, totalSek, row.amount, currency, rowSek)
    const fallback =
      facts.total == null && facts.prominentAmounts.length > 0
        ? bestProminentAmountVariance(facts.prominentAmounts, facts.currency, row.amount, currency, rowSek)
        : null
    if (fallback) amountVariance = fallback.variance

    const dateVariance = Math.abs((new Date(row.date).getTime() - anchor.getTime()) / (1000 * 60 * 60 * 24))
    // On a provider's own feed the name that counts is the provider's, never
    // the row's text: a fee row names the buyer of the sale it was taken on.
    const provider = row.import_source ? PROVIDER_OWN_FEEDS.get(row.import_source) : undefined
    const merchant = provider ?? (row.merchant_name || row.description || '')
    const similarity = facts.supplier ? calculateMerchantSimilarity(facts.supplier, merchant) : 0
    const namesAgree = similarity >= NAME_AGREEMENT
    const evidence = provider ? namesAgree : namesAgree || amountVariance != null
    const scored = calculateMatchConfidence(dateVariance, amountVariance, similarity, UNDERLAG_MATCH_DATE_TOLERANCE_DAYS)
    let confidence = fallback ? roundOre(scored.confidence * FALLBACK_CONFIDENCE_FACTOR) : scored.confidence
    if (!evidence) confidence = roundOre(confidence * WITHOUT_EVIDENCE_FACTOR)
    // The reasons as the matcher gives them with the date left out, when the
    // date was only today's stand-in.
    const reasons = facts.invoiceDate
      ? scored.matchReasons
      : calculateMatchConfidence(
          UNDERLAG_MATCH_DATE_TOLERANCE_DAYS,
          amountVariance,
          similarity,
          UNDERLAG_MATCH_DATE_TOLERANCE_DAYS,
        ).matchReasons
    return {
      row,
      currency,
      amountSek: currency === 'SEK' ? null : roundOre(rowSek),
      confidence,
      reasons,
      evidence,
    }
  })
  return ranked.sort((a, b) => Number(b.evidence) - Number(a.evidence) || b.confidence - a.confidence)
}

/**
 * The rows a list offers for an underlag: every ranked row for a search the
 * person typed (they asked for those words), only the rows with evidence
 * without one, so a list of suggestions never fills up on dates alone.
 */
export function offeredBankRows<T extends UnbookedBankRow>(
  ranked: readonly RankedBankRow<T>[],
  searched: boolean,
): RankedBankRow<T>[] {
  return searched ? [...ranked] : ranked.filter((r) => r.evidence)
}
