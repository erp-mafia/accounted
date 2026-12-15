import { describe, expect, it } from 'vitest'
import { PAYMENT_FEED_TRANSACTION_KINDS } from '@accounted/connect-contract'
import { FEED_CONNECTOR_IMPORT_SOURCES } from '@/lib/bookkeeping/feed-row-coverage'
import { PROVIDER_BOOKING_ID_SOURCES } from '@/lib/transactions/external-id'
import { PAYMENT_FEED_PAYOUT_PLATFORMS, TRANSACTION_METHODS } from '@/types'
import { kustomPayoutExternalId } from '../../kustom-settlement'
import {
  PAYMENT_FEED_IMPORT_SOURCE,
  isPaymentFeedPayoutPlatform,
  mapPaymentFeedPayout,
  mapPaymentFeedTransaction,
  paymentFeedTransactionExternalId,
} from '../mapping'
import { feedPayout, feedTransaction } from './fixtures'

const CONTEXT = { provider: 'examplepay', merchantRef: 'M100', accountRef: 'acc-sek', archivedPageIds: ['doc-0', null] }

describe('paymentFeedTransactionExternalId', () => {
  // Frozen: the key every stored row is found by. A change orphans them all.
  it('is pf_{provider}_{merchant}_{account}_{id}', () => {
    expect(paymentFeedTransactionExternalId('examplepay', 'M100', 'acc-sek', 'tx-1')).toBe('pf_examplepay_M100_acc-sek_tx-1')
  })

  it('belongs to a feed whose stored ids are the provider\'s own per-booking references', () => {
    expect(PROVIDER_BOOKING_ID_SOURCES.has(PAYMENT_FEED_IMPORT_SOURCE)).toBe(true)
  })

  it("is a feed whose rows the booking doors refuse on a day the books already hold on their account", () => {
    expect(FEED_CONNECTOR_IMPORT_SOURCES).toContain(PAYMENT_FEED_IMPORT_SOURCE)
  })
})

describe('mapPaymentFeedTransaction', () => {
  it('maps a row of the balance to an ingest row, keyed by the provider\'s own id', () => {
    expect(mapPaymentFeedTransaction(feedTransaction(), CONTEXT)).toEqual({
      date: '2026-12-10',
      description: 'Betalning order 1042',
      amount: 1250,
      currency: 'SEK',
      external_id: 'pf_examplepay_M100_acc-sek_tx-1',
      merchant_name: 'Anna Andersson',
      reference: '1042',
      import_source: 'payment_feed',
      provider_transaction_id: 'tx-1',
      raw_document_id: 'doc-0',
      instructed_amount: null,
      instructed_currency: null,
      exchange_rate: null,
    })
  })

  it('never builds the key from the text, the date or the amount', () => {
    const one = mapPaymentFeedTransaction(feedTransaction(), CONTEXT)
    const corrected = mapPaymentFeedTransaction(
      feedTransaction({ description: 'Annan text', bookingDate: '2026-12-11', amount: 99, reference: null, counterpartyName: null }),
      CONTEXT,
    )
    expect(corrected.external_id).toBe(one.external_id)
    expect(mapPaymentFeedTransaction(feedTransaction({ id: 'tx-2' }), CONTEXT).external_id).not.toBe(one.external_id)
    expect(mapPaymentFeedTransaction(feedTransaction(), { ...CONTEXT, accountRef: 'acc-eur' }).external_id).not.toBe(one.external_id)
  })

  it('states the payment rail only where the kind says it', () => {
    const methodOf = (kind: (typeof PAYMENT_FEED_TRANSACTION_KINDS)[number]) =>
      mapPaymentFeedTransaction(feedTransaction({ kind }), CONTEXT).transaction_method ?? null
    expect(Object.fromEntries(PAYMENT_FEED_TRANSACTION_KINDS.map((kind) => [kind, methodOf(kind)]))).toEqual({
      payment: null,
      refund: null,
      fee: 'fee',
      payout: 'transfer',
      topup: 'transfer',
      conversion: null,
      chargeback: null,
      adjustment: 'adjustment',
      other: null,
    })
    for (const kind of PAYMENT_FEED_TRANSACTION_KINDS) {
      const method = methodOf(kind)
      if (method !== null) expect(TRANSACTION_METHODS).toContain(method)
    }
  })

  it('links the row to the archived page it arrived in, and to none when that page was not archived', () => {
    expect(mapPaymentFeedTransaction(feedTransaction({ rawPageIndex: 1 }), CONTEXT).raw_document_id).toBeNull()
    expect(mapPaymentFeedTransaction(feedTransaction({ rawPageIndex: 7 }), CONTEXT).raw_document_id).toBeNull()
  })

  it('keeps what the counterparty paid in another currency, and the provider\'s rate only on a SEK row', () => {
    const sek = mapPaymentFeedTransaction(feedTransaction({ instructedAmount: 110, instructedCurrency: 'EUR', exchangeRate: 11.36 }), CONTEXT)
    expect(sek).toMatchObject({ instructed_amount: 110, instructed_currency: 'EUR', exchange_rate: 11.36 })
    const eur = mapPaymentFeedTransaction(
      feedTransaction({ currency: 'EUR', amount: 100, instructedAmount: 1136, instructedCurrency: 'SEK', exchangeRate: 0.088 }),
      CONTEXT,
    )
    expect(eur).toMatchObject({ currency: 'EUR', instructed_amount: 1136, instructed_currency: 'SEK', exchange_rate: null })
    const same = mapPaymentFeedTransaction(feedTransaction({ instructedAmount: 1250, instructedCurrency: 'SEK', exchangeRate: 1 }), CONTEXT)
    expect(same).toMatchObject({ instructed_amount: null, instructed_currency: null, exchange_rate: null })
  })
})

describe('mapPaymentFeedPayout', () => {
  const kustom = { provider: 'kustom', merchantRef: 'M100' }

  it('maps a payout to the record the payout store keeps', () => {
    expect(mapPaymentFeedPayout(feedPayout(), kustom)).toEqual({
      ok: true,
      record: {
        platform: 'kustom',
        store_scope: 'M100',
        external_id: 'kustom_M100_payout_PAY123',
        reference: 'PAY123',
        payout_date: '2026-12-11',
        currency: 'SEK',
        amount: 934.37,
        lines: [
          { kind: 'sale', amount: 1250 },
          { kind: 'return', amount: -300 },
          { kind: 'fee', amount: -12.5 },
          { kind: 'fee_vat', amount: -3.13 },
        ],
      },
    })
  })

  it("stores a Kustom payout under the key the uploaded settlement report stores it under", () => {
    const mapped = mapPaymentFeedPayout(feedPayout(), kustom)
    if (!mapped.ok) throw new Error(mapped.reason)
    expect(mapped.record.external_id).toBe(
      kustomPayoutExternalId({ merchantId: 'M100', reference: 'PAY123', payoutDate: '2026-12-11', settlement: 934.37 }),
    )
  })

  it('takes every platform of the list, under its own slug', () => {
    for (const provider of PAYMENT_FEED_PAYOUT_PLATFORMS) {
      const mapped = mapPaymentFeedPayout(feedPayout(), { provider, merchantRef: 'M100' })
      expect(mapped).toMatchObject({ ok: true, record: { platform: provider, external_id: `${provider}_M100_payout_PAY123` } })
    }
  })

  it('stores no payout of a provider outside the list', () => {
    expect(isPaymentFeedPayoutPlatform('examplepay')).toBe(false)
    expect(isPaymentFeedPayoutPlatform('shopify')).toBe(false)
    expect(mapPaymentFeedPayout(feedPayout(), { provider: 'examplepay', merchantRef: 'M100' })).toEqual({ ok: false, reason: 'platform_not_listed' })
  })

  it('stores no payout that reached no bank, that states no parts, or whose parts do not add up', () => {
    expect(mapPaymentFeedPayout(feedPayout({ amount: 0 }), kustom)).toEqual({ ok: false, reason: 'amount_not_positive' })
    expect(mapPaymentFeedPayout(feedPayout({ amount: -50, lines: [{ kind: 'adjustment', amount: -50 }] }), kustom)).toEqual({
      ok: false,
      reason: 'amount_not_positive',
    })
    expect(mapPaymentFeedPayout(feedPayout({ lines: [] }), kustom)).toEqual({ ok: false, reason: 'no_lines' })
    expect(mapPaymentFeedPayout(feedPayout({ amount: 934.38 }), kustom)).toEqual({ ok: false, reason: 'lines_do_not_add_up' })
  })

  it('refuses a part signed against its kind instead of storing it turned around', () => {
    // 100 "sold" as a negative part and 150 "fee" as a positive one add up to 50, but neither means what its kind says.
    const turned = feedPayout({ amount: 50, lines: [{ kind: 'sale', amount: -100 }, { kind: 'fee', amount: 150 }] })
    expect(mapPaymentFeedPayout(turned, kustom)).toEqual({ ok: false, reason: 'lines_do_not_add_up' })
  })

  it('adds up to the öre, not to the float', () => {
    const payout = feedPayout({ amount: 0.3, lines: [{ kind: 'sale', amount: 0.1 }, { kind: 'release', amount: 0.2 }] })
    expect(mapPaymentFeedPayout(payout, kustom)).toMatchObject({ ok: true, record: { amount: 0.3 } })
  })
})
