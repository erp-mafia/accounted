import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { listPayoutsPage, storeWebshopPayouts, withdrawWebshopPayouts } = vi.hoisted(() => ({
  listPayoutsPage: vi.fn(),
  storeWebshopPayouts: vi.fn(),
  withdrawWebshopPayouts: vi.fn(),
}))
vi.mock('../lib/api-client', () => ({ listPayoutsPage: (...args: unknown[]) => listPayoutsPage(...args) }))
vi.mock('@/lib/webshop-orders/payout-store', () => ({
  storeWebshopPayouts: (...args: unknown[]) => storeWebshopPayouts(...args),
  withdrawWebshopPayouts: (...args: unknown[]) => withdrawWebshopPayouts(...args),
}))

import { pairRowsWithPayouts } from '@/lib/webshop-orders/payout-proposals'
import { planPayoutVoucher } from '@/lib/webshop-orders/payouts'
import { shopifyPayoutExternalId, shopifyPayoutRecord, syncShopifyPayouts } from '../lib/payout-sync'
import type { ShopifyPayout } from '../types'

const zero = { amount: '0.00' }
const money = (amount: string) => ({ amount })

/** 1 000 kr charged, 120 kr refunded, 34,50 kr in fees: 845,50 kr paid out. */
function payout(over: Partial<ShopifyPayout> = {}, summary: Partial<ShopifyPayout['summary']> = {}): ShopifyPayout {
  return {
    legacyResourceId: '168750317903',
    issuedAt: '2026-11-04T23:30:00Z',
    status: 'PAID',
    transactionType: 'DEPOSIT',
    net: { amount: '845.50', currencyCode: 'SEK' },
    summary: {
      adjustmentsFee: zero,
      adjustmentsGross: zero,
      advanceFees: zero,
      advanceGross: zero,
      chargesFee: money('34.50'),
      chargesGross: money('1000.00'),
      refundsFee: zero,
      refundsFeeGross: money('-120.00'),
      reservedFundsFee: zero,
      reservedFundsGross: zero,
      retriedPayoutsFee: zero,
      retriedPayoutsGross: zero,
      ...summary,
    },
    ...over,
  }
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

describe('shopifyPayoutRecord', () => {
  it('reads a paid deposit as sale, return and fee, adding up to the payout, dated the Swedish day', () => {
    const outcome = shopifyPayoutRecord('butik.myshopify.com', payout())
    expect(outcome).toEqual({
      ok: true,
      record: {
        platform: 'shopify',
        store_scope: 'butik.myshopify.com',
        external_id: shopifyPayoutExternalId('butik.myshopify.com', '168750317903'),
        reference: '168750317903',
        // 23:30 UTC on 4 November is 5 November in Stockholm.
        payout_date: '2026-11-05',
        currency: 'SEK',
        amount: 845.5,
        lines: [
          { kind: 'sale', amount: 1000 },
          { kind: 'return', amount: -120 },
          { kind: 'fee', amount: -34.5 },
        ],
      },
    })
    if (!outcome.ok) return
    // The verifikat the bank row is proposed: bank 845,50 + fee 34,50 = 1686 880,00, no fee VAT.
    const planned = planPayoutVoucher({ payout: outcome.record, clearingAccount: '1686', vatRegistered: true })
    if (!planned.ok) throw new Error(planned.reason)
    expect(planned.plan.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['6570', 34.5, 0],
      ['1686', 0, 880],
    ])
  })

  it('reads fees reported as deductions the same way: the payout decides their sign', () => {
    const outcome = shopifyPayoutRecord('s', payout({}, { chargesFee: money('-34.50') }))
    expect(outcome.ok && outcome.record.lines).toEqual([
      { kind: 'sale', amount: 1000 },
      { kind: 'return', amount: -120 },
      { kind: 'fee', amount: -34.5 },
    ])
  })

  it('keeps reserved funds as a holdback or a release, and adjustments for a person', () => {
    const held = shopifyPayoutRecord('s', payout({ net: { amount: '745.50', currencyCode: 'SEK' } }, { reservedFundsGross: money('-100.00') }))
    expect(held.ok && held.record.lines).toContainEqual({ kind: 'holdback', amount: -100 })
    const adjusted = shopifyPayoutRecord('s', payout({ net: { amount: '840.50', currencyCode: 'SEK' } }, { adjustmentsGross: money('-5.00') }))
    expect(adjusted.ok && adjusted.record.lines).toContainEqual({ kind: 'adjustment', amount: -5 })
    if (!adjusted.ok) return
    expect(planPayoutVoucher({ payout: adjusted.record, clearingAccount: '1686', vatRegistered: true })).toEqual({ ok: false, reason: 'adjustment' })
  })

  it('reads a scheduled payout before the money lands, so the bank row finds it the same morning', () => {
    const outcome = shopifyPayoutRecord('s', payout({ status: 'SCHEDULED', issuedAt: '2026-12-10T00:00:00Z' }))
    if (!outcome.ok) throw new Error(outcome.reason)
    const row = { id: 'row-1', date: '2026-12-10', amount: 845.5, currency: 'SEK' }
    expect(pairRowsWithPayouts([row], [{ id: 'payout-1', ...outcome.record }]).get('row-1')?.id).toBe('payout-1')
  })

  it('leaves out a payout that never reaches the bank, and one whose summary does not add up', () => {
    expect(shopifyPayoutRecord('s', payout({ status: 'FAILED' }))).toEqual({ ok: false, reason: 'not_paid' })
    expect(shopifyPayoutRecord('s', payout({ status: 'CANCELED' }))).toEqual({ ok: false, reason: 'not_paid' })
    expect(shopifyPayoutRecord('s', payout({ transactionType: 'WITHDRAWAL' }))).toEqual({ ok: false, reason: 'not_paid' })
    expect(shopifyPayoutRecord('s', payout({ net: { amount: '0.00', currencyCode: 'SEK' } }))).toEqual({ ok: false, reason: 'not_paid' })
    expect(shopifyPayoutRecord('s', payout({ status: 'IN_TRANSIT' })).ok).toBe(true)
    expect(shopifyPayoutRecord('s', payout({ net: { amount: '850.00', currencyCode: 'SEK' } }))).toEqual({ ok: false, reason: 'unreadable' })
    expect(shopifyPayoutRecord('s', payout({}, { chargesGross: money('abc') }))).toEqual({ ok: false, reason: 'unreadable' })
  })
})

describe('syncShopifyPayouts', () => {
  const args = { companyId: 'company-1', userId: 'user-1', shopScope: 'butik.myshopify.com', connectionId: 'conn-1', today: '2026-11-28' }

  beforeEach(() => {
    vi.clearAllMocks()
    storeWebshopPayouts.mockResolvedValue(undefined)
    withdrawWebshopPayouts.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads the last weeks\' payouts, stores the deposits and takes back one that failed', async () => {
    listPayoutsPage.mockResolvedValueOnce({
      kind: 'page',
      payouts: [payout({ legacyResourceId: '3', status: 'SCHEDULED' }), payout(), payout({ legacyResourceId: '2', status: 'FAILED' }), payout({ legacyResourceId: '1', status: 'SOMETHING_NEW' })],
      hasNextPage: false,
      endCursor: null,
    })
    const summary = await syncShopifyPayouts({} as never, {} as never, args, log)
    expect(summary).toEqual({ stored: 2, skipped: 2, scopeMissing: false })
    expect(withdrawWebshopPayouts).toHaveBeenCalledWith({}, 'company-1', [shopifyPayoutExternalId('butik.myshopify.com', '2'), shopifyPayoutExternalId('butik.myshopify.com', '1')])
    expect(listPayoutsPage).toHaveBeenCalledWith({}, { issuedOnOrAfter: '2026-10-24', after: null })
    const [, companyId, userId, records] = storeWebshopPayouts.mock.calls[0] as [unknown, string, string, Array<{ external_id: string }>]
    expect([companyId, userId, records.map((r) => r.external_id)]).toEqual([
      'company-1',
      'user-1',
      [shopifyPayoutExternalId('butik.myshopify.com', '3'), shopifyPayoutExternalId('butik.myshopify.com', '168750317903')],
    ])
  })

  it('stops at the first payout older than the lookback, even when the store ignored the date filter', async () => {
    listPayoutsPage.mockResolvedValueOnce({
      kind: 'page',
      payouts: [payout(), payout({ legacyResourceId: 'old', issuedAt: '2026-10-20T10:00:00Z' })],
      hasNextPage: true,
      endCursor: 'c1',
    })
    const summary = await syncShopifyPayouts({} as never, {} as never, args, log)
    expect(summary).toEqual({ stored: 1, skipped: 0, scopeMissing: false })
    expect(listPayoutsPage).toHaveBeenCalledTimes(1)
  })

  it('says the scopes are missing and stores nothing', async () => {
    listPayoutsPage.mockResolvedValueOnce({ kind: 'scope_missing' })
    expect(await syncShopifyPayouts({} as never, {} as never, args, log)).toEqual({ stored: 0, skipped: 0, scopeMissing: true })
    expect(storeWebshopPayouts).not.toHaveBeenCalled()
  })

  it('reads nothing more for a store without Shopify Payments', async () => {
    listPayoutsPage.mockResolvedValueOnce({ kind: 'no_account' })
    expect(await syncShopifyPayouts({} as never, {} as never, args, log)).toEqual({ stored: 0, skipped: 0, scopeMissing: false })
    expect(storeWebshopPayouts).not.toHaveBeenCalled()
  })

  it('reads no page once the run\'s deadline has passed', async () => {
    expect(await syncShopifyPayouts({} as never, {} as never, { ...args, deadlineMs: Date.now() - 1 }, log)).toBeUndefined()
    expect(listPayoutsPage).not.toHaveBeenCalled()
    expect(storeWebshopPayouts).not.toHaveBeenCalled()
  })

  it('stores nothing when the deadline passes while it reads: the next run reads the payouts again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const deadlineMs = Date.now() + 60_000
    listPayoutsPage.mockImplementationOnce(async () => {
      vi.setSystemTime(deadlineMs + 1)
      return { kind: 'page', payouts: [payout()], hasNextPage: true, endCursor: 'c1' }
    })
    expect(await syncShopifyPayouts({} as never, {} as never, { ...args, deadlineMs }, log)).toBeUndefined()
    expect(listPayoutsPage).toHaveBeenCalledTimes(1)
    expect(storeWebshopPayouts).not.toHaveBeenCalled()
  })
})
