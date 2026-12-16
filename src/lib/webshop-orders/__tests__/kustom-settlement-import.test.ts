import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const upsertMock = vi.fn()
vi.mock('../ingest', () => ({ upsertWebshopOrders: (...args: unknown[]) => upsertMock(...args) }))
const storeMock = vi.fn()
const withdrawMock = vi.fn()
vi.mock('../payout-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../payout-store')>()),
  storeWebshopPayouts: (...args: unknown[]) => storeMock(...args),
  withdrawWebshopPayouts: (...args: unknown[]) => withdrawMock(...args),
}))

import { companyHasShopFeedOrders, importKustomSettlementReport } from '../kustom-settlement-import'

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()
const service = { marker: 'service' } as unknown as SupabaseClient
const serviceFactory = vi.fn(() => service)
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

/** One payout of merchant M100: 1 250 sold, 300 returned, 12,50 fees and 3,13 VAT on them, 934,37 paid out. */
const REPORT = [
  'total_sale_amount;total_fee_amount;total_return_amount;total_settlement_amount;total_tax_amount;payment_reference;settlement_currency;payout_date;merchant_id',
  '1250.00;12.50;300.00;934.37;3.13;PAY123;SEK;2026-11-19T00:00:00.000Z;M100',
  'type;capture_date;sale_date;order_id;short_order_id;capture_id;merchant_reference1;amount;posting_currency;refund_id;purchase_country;tax_rate_1;tax_amount_1',
  'SALE;2026-11-18T09:00:00.000Z;2026-11-17T20:00:00.000Z;order-a;AAAA-1;cap-1;REFA;1250.00;SEK;;SE;2500;250.00',
  'RETURN;2026-11-18T07:00:00.000Z;2026-10-02T10:00:00.000Z;order-c;CCCC;;REFC;300.00;SEK;ref-1;SE;2500;60.00',
].join('\n')

const context = (over: Record<string, unknown> = {}) => ({
  supabase: supabase as unknown as SupabaseClient,
  service: serviceFactory,
  companyId: 'company-1',
  userId: 'user-1',
  log,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  upsertMock.mockResolvedValue({ inserted: 2, updated: 0, unchanged: 0, frozenFlagged: 0, crossMarked: 0, errors: 0 })
  storeMock.mockResolvedValue(undefined)
})

describe('importKustomSettlementReport', () => {
  it('writes the sales and returns for the company, stores the payout, and answers what it read', async () => {
    enqueue({ data: [] })
    const outcome = await importKustomSettlementReport(context(), REPORT)
    expect(outcome).toMatchObject({
      ok: true,
      data: { sales: 1, refunds: 1, inserted: 2, payouts_recorded: 1, sales_held: 0, returns_held: 0, returns_left_out: [] },
    })
    if (!outcome.ok) return
    expect(outcome.data.payouts).toMatchObject([{ merchantId: 'M100', reference: 'PAY123', settlement: 934.37 }])
    expect(upsertMock).toHaveBeenCalledWith(service, 'company-1', 'user-1', expect.any(Array))
    expect(storeMock).toHaveBeenCalledWith(service, 'company-1', 'user-1', [expect.objectContaining({ external_id: 'kustom_M100_payout_PAY123' })])
  })

  it("reads a report of the merchant the caller expects, and refuses another merchant's before anything is read or written", async () => {
    enqueue({ data: [] })
    expect(await importKustomSettlementReport(context({ expectedMerchantId: 'M100' }), REPORT)).toMatchObject({ ok: true })

    vi.clearAllMocks()
    expect(await importKustomSettlementReport(context({ expectedMerchantId: 'M999' }), REPORT)).toEqual({
      ok: false,
      code: 'KUSTOM_SETTLEMENT_OTHER_MERCHANT',
    })
    expect(serviceFactory).not.toHaveBeenCalled()
    expect(upsertMock).not.toHaveBeenCalled()
    expect(storeMock).not.toHaveBeenCalled()
  })

  it("answers the reader's refusal as it is, without asking for the service client", async () => {
    expect(await importKustomSettlementReport(context(), 'Datum;Text;Belopp\n2026-11-18;Insättning;100,00')).toEqual({
      ok: false,
      code: 'KUSTOM_SETTLEMENT_NOT_RECOGNIZED',
    })
    expect(serviceFactory).not.toHaveBeenCalled()
  })

  it('fails when the shop feeds cannot be asked, when rows are not saved, and when the payout is not stored', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    expect(await importKustomSettlementReport(context(), REPORT)).toEqual({ ok: false, code: 'KUSTOM_SETTLEMENT_IMPORT_FAILED' })
    expect(upsertMock).not.toHaveBeenCalled()

    enqueue({ data: [] })
    upsertMock.mockResolvedValueOnce({ inserted: 0, updated: 0, unchanged: 0, frozenFlagged: 0, crossMarked: 0, errors: 1, firstError: 'x' })
    expect(await importKustomSettlementReport(context(), REPORT)).toEqual({ ok: false, code: 'KUSTOM_SETTLEMENT_IMPORT_FAILED' })
    expect(storeMock).not.toHaveBeenCalled()

    enqueue({ data: [] })
    storeMock.mockRejectedValueOnce(new Error('not stored'))
    expect(await importKustomSettlementReport(context(), REPORT)).toEqual({ ok: false, code: 'KUSTOM_SETTLEMENT_IMPORT_FAILED' })
  })

  // #3810: the upload reads the same rule the booking doors do (same-order.ts).
  describe('an order the shop feed also has', () => {
    const shopRow = (orderNumber: string, over: Record<string, unknown> = {}) => ({
      id: `shop-${orderNumber}`,
      platform: 'woocommerce',
      order_number: orderNumber,
      row_type: 'order',
      status: 'processing',
      is_paid: true,
      journal_entry_id: null,
      manually_booked_at: null,
      manually_voided: false,
      invoice_id: null,
      hidden_at: null,
      legacy_transaction_id: null,
      ...over,
    })
    const kustomRow = (orderNumber: string, over: Record<string, unknown> = {}) =>
      shopRow(orderNumber, { id: `kustom-${orderNumber}`, platform: 'kustom', ...over })
    const written = () =>
      upsertMock.mock.calls[0][3] as Array<{ order_number: string; row_type: string; is_paid: boolean; payment_method_title: string }>

    it("holds the sale and leaves out the return while nothing of the order is booked: the shop's row books it", async () => {
      enqueue({ data: [shopRow('REFA'), shopRow('REFC')] }) // the shop's rows of the report's orders
      enqueue({ data: [] }) // no Kustom row of them yet
      const outcome = await importKustomSettlementReport(context(), REPORT)
      expect(outcome).toMatchObject({ ok: true, data: { sales_held: 1, returns_left_out: [{ currency: 'SEK', count: 1, total: 300 }] } })
      expect(written()).toEqual([
        expect.objectContaining({
          order_number: 'REFA',
          row_type: 'order',
          is_paid: false,
          payment_method_title: expect.stringContaining('finns redan från butiken'),
        }),
      ])
    })

    it('imports the sale and the return bookable when a Kustom row of the order is booked: the order stays with Kustom', async () => {
      enqueue({ data: [shopRow('REFA'), shopRow('REFC')] })
      enqueue({ data: [kustomRow('REFA', { journal_entry_id: 'je-a' }), kustomRow('REFC', { journal_entry_id: 'je-c' })] })
      enqueue({
        data: [
          { id: 'je-a', status: 'posted', voucher_series: 'A', fiscal_period_id: 'fp-1' },
          { id: 'je-c', status: 'posted', voucher_series: 'A', fiscal_period_id: 'fp-1' },
        ],
      })
      const outcome = await importKustomSettlementReport(context(), REPORT)
      expect(outcome).toMatchObject({ ok: true, data: { sales_held: 0, returns_held: 0, returns_left_out: [] } })
      expect(written()).toEqual([
        expect.objectContaining({ order_number: 'REFA', row_type: 'order', is_paid: true, payment_method_title: 'Kustom' }),
        expect.objectContaining({ order_number: 'REFC', row_type: 'refund', payment_method_title: 'Kustom' }),
      ])
    })

    it("imports the return bookable when Kustom booked the sale and a person marked the shop's copy as booked", async () => {
      enqueue({ data: [shopRow('REFC', { manually_booked_at: '2026-11-01T10:00:00Z' })] })
      enqueue({ data: [kustomRow('REFC', { journal_entry_id: 'je-c' })] })
      enqueue({ data: [{ id: 'je-c', status: 'posted', voucher_series: 'A', fiscal_period_id: 'fp-1' }] })
      const outcome = await importKustomSettlementReport(context(), REPORT)
      expect(outcome).toMatchObject({ ok: true, data: { returns_left_out: [] } })
      expect(written()).toContainEqual(expect.objectContaining({ order_number: 'REFC', row_type: 'refund', payment_method_title: 'Kustom' }))
    })

    it("imports the sale bookable when a person hid every row the shop feed holds of the order", async () => {
      enqueue({ data: [shopRow('REFA', { hidden_at: '2026-11-01T10:00:00Z' })] })
      enqueue({ data: [] })
      const outcome = await importKustomSettlementReport(context(), REPORT)
      expect(outcome).toMatchObject({ ok: true, data: { sales_held: 0 } })
      expect(written()[0]).toMatchObject({ order_number: 'REFA', is_paid: true, payment_method_title: 'Kustom' })
    })

    it("holds the sale when the shop's row of the order is booked", async () => {
      enqueue({ data: [shopRow('REFA', { journal_entry_id: 'je-s' })] })
      enqueue({ data: [] })
      enqueue({ data: [{ id: 'je-s', status: 'posted', voucher_series: 'A', fiscal_period_id: 'fp-1' }] })
      const outcome = await importKustomSettlementReport(context(), REPORT)
      expect(outcome).toMatchObject({ ok: true, data: { sales_held: 1 } })
      expect(written()[0]).toMatchObject({ order_number: 'REFA', is_paid: false })
    })
  })
})

describe('companyHasShopFeedOrders', () => {
  const ask = () => companyHasShopFeedOrders(supabase as unknown as SupabaseClient, 'company-1', log)

  it("answers whether the company holds an order from a shop feed, asking for the same feeds the import holds a sale against", async () => {
    enqueue({ data: [{ id: 'order-1' }] })
    expect(await ask()).toBe(true)
    expect(findCall('webshop_orders', 'eq')).toEqual(['company_id', 'company-1'])
    const shopFeeds = findCall('webshop_orders', 'in')
    expect(shopFeeds).toEqual(['platform', ['woocommerce', 'shopify', 'nyehandel', 'api']])

    // The import's own lookup names the same feeds.
    reset()
    enqueue({ data: [] })
    await importKustomSettlementReport(context(), REPORT)
    expect(findCall('webshop_orders', 'in')).toEqual(shopFeeds)

    reset()
    enqueue({ data: [] })
    expect(await ask()).toBe(false)
  })

  it('answers null when the orders cannot be asked for', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    expect(await ask()).toBeNull()
  })
})
