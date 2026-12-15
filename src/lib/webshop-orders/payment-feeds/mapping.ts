import type { PaymentFeedPayout, PaymentFeedTransaction, PaymentFeedTransactionKind } from '@accounted/connect-contract'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { equalOre, roundOre, sumOre } from '@/lib/money'
import { PAYMENT_FEED_PAYOUT_PLATFORMS, type PaymentFeedPayoutPlatform, type RawTransaction, type TransactionMethod } from '@/types'
import { webshopPayoutExternalId, type WebshopPayoutRecord } from '../payout-store'
import { payoutLines } from '../payouts'

/**
 * What a payment feed's answers become in the ledger: a row of a provider
 * balance becomes a bank-like row (transactions), a payout becomes a stored
 * payout (webshop_payouts). Pure: nothing here reads or writes.
 */

/**
 * transactions.import_source of every payment feed row, whichever provider
 * it came from. It is the namespace of paymentFeedTransactionExternalId, and
 * lib/transactions/external-id.ts lists it among the feeds whose stored id is
 * the provider's own per-booking reference. lib/bookkeeping/feed-row-coverage.ts
 * lists it among the feeds whose rows categorize and bulk book refuse on a
 * day the books already hold on the row's account.
 */
export const PAYMENT_FEED_IMPORT_SOURCE = 'payment_feed'

/**
 * ⚠️ STORED-KEY FORMAT. Persisted to transactions.external_id, and dedup
 * compares stored ids byte for byte: `pf_{provider}_{merchant}_{account}_{id}`,
 * built only from the provider's slug, the connected merchant's ref, the
 * balance's ref and the provider's own id of the row, which is unique within
 * the balance and the same on every read. Never from the row's text, date or
 * amount. Changing the template orphans every stored row and imports the
 * whole feed again on the next read; a change must ship a coordinated
 * backfill.
 *
 * The id is only ever compared whole. Nothing splits it into its parts: the
 * two patterns ingest reads ids by (lib/transactions/external-id.ts) are of
 * the bank feeds' own `{prefix}_{scope}_{date}_{öre}_{n}` scheme, a batch of
 * this feed is never re-keyed (it states stableExternalIds), and the `pf_`
 * head keeps it out of every other scheme's family. The parts are therefore
 * joined as they are, not escaped.
 */
export function paymentFeedTransactionExternalId(provider: string, merchantRef: string, accountRef: string, id: string): string {
  return `pf_${provider}_${merchantRef}_${accountRef}_${id}`
}

/**
 * The payment rail, only where the row's kind states it: a fee is a fee, a
 * payout to and a top-up from the company's own bank account are transfers,
 * an adjustment is an adjustment. A payment, refund or chargeback can have
 * been paid by card, invoice or Swish, and a conversion or an unrecognised
 * row has no rail of its own, so those carry none.
 */
const METHOD_OF_KIND: Partial<Record<PaymentFeedTransactionKind, TransactionMethod>> = {
  fee: 'fee',
  payout: 'transfer',
  topup: 'transfer',
  adjustment: 'adjustment',
}

export interface PaymentFeedRowContext {
  provider: string
  merchantRef: string
  accountRef: string
  /** The archived document of each raw page of the answer, by rawPageIndex; null where a page was not archived. */
  archivedPageIds: ReadonlyArray<string | null>
}

/** One row of the balance as an ingest row. */
export function mapPaymentFeedTransaction(tx: PaymentFeedTransaction, context: PaymentFeedRowContext): RawTransaction {
  const currency = tx.currency.toUpperCase()
  const instructedCurrency = tx.instructedCurrency?.toUpperCase() ?? null
  const otherCurrencyPayment = tx.instructedAmount !== null && instructedCurrency !== null && instructedCurrency !== currency
  const method = METHOD_OF_KIND[tx.kind]
  return {
    date: tx.bookingDate,
    description: tx.description,
    amount: roundOre(tx.amount),
    currency,
    external_id: paymentFeedTransactionExternalId(context.provider, context.merchantRef, context.accountRef, tx.id),
    merchant_name: tx.counterpartyName,
    reference: tx.reference,
    import_source: PAYMENT_FEED_IMPORT_SOURCE,
    ...(method ? { transaction_method: method } : {}),
    provider_transaction_id: tx.id,
    raw_document_id: context.archivedPageIds[tx.rawPageIndex] ?? null,
    instructed_amount: otherCurrencyPayment ? tx.instructedAmount : null,
    instructed_currency: otherCurrencyPayment ? instructedCurrency : null,
    // The provider's rate only where the row's own amount is already in the
    // ledger currency, as for a bank row: on another currency's account
    // exchange_rate is the Riksbanken rate ingest fetches.
    exchange_rate: otherCurrencyPayment && isLedgerCurrency(currency) ? tx.exchangeRate : null,
  }
}

/** Why a payout of the feed is not stored. */
export type PaymentFeedPayoutSkipReason =
  /** The provider is not among the payout platforms a feed may store. */
  | 'platform_not_listed'
  /** Nothing reached the bank: no bank row to propose it on. */
  | 'amount_not_positive'
  /** The provider states the payout's amount only: what it settles cannot be told. */
  | 'no_lines'
  /** The parts do not add up to the payout. */
  | 'lines_do_not_add_up'

export function isPaymentFeedPayoutPlatform(provider: string): provider is PaymentFeedPayoutPlatform {
  return (PAYMENT_FEED_PAYOUT_PLATFORMS as readonly string[]).includes(provider)
}

/**
 * A payout as the record the payout store keeps, or why it is not stored.
 * The platform is the provider's slug, the store scope the connected
 * merchant's ref, and the key the payout store's own
 * (webshopPayoutExternalId), so a payout already stored from an uploaded
 * report is the same row.
 */
export function mapPaymentFeedPayout(
  payout: PaymentFeedPayout,
  context: { provider: string; merchantRef: string },
): { ok: true; record: WebshopPayoutRecord } | { ok: false; reason: PaymentFeedPayoutSkipReason } {
  if (!isPaymentFeedPayoutPlatform(context.provider)) return { ok: false, reason: 'platform_not_listed' }
  const amount = roundOre(payout.amount)
  if (!(amount > 0)) return { ok: false, reason: 'amount_not_positive' }
  if (payout.lines.length === 0) return { ok: false, reason: 'no_lines' }
  if (!equalOre(sumOre(payout.lines.map((line) => line.amount)), amount)) return { ok: false, reason: 'lines_do_not_add_up' }
  // The store signs each part by its kind: a part the feed signed the other
  // way would no longer add up, and is refused here instead of stored wrong.
  const lines = payoutLines(payout.lines.map((line) => [line.kind, line.amount]))
  if (!equalOre(sumOre(lines.map((line) => line.amount)), amount)) return { ok: false, reason: 'lines_do_not_add_up' }
  return {
    ok: true,
    record: {
      platform: context.provider,
      store_scope: context.merchantRef,
      external_id: webshopPayoutExternalId(context.provider, context.merchantRef, payout.reference),
      reference: payout.reference,
      payout_date: payout.payoutDate,
      currency: payout.currency.toUpperCase(),
      amount,
      lines,
    },
  }
}
