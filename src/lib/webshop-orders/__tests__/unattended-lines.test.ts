import { describe, expect, it, vi } from 'vitest'
import { createFakeDb } from '@/lib/pos-sales/__tests__/fake-db'
import type { WebshopOrder, WebshopStoreSettings } from '@/types'
import { deriveUnattendedOrderLines } from '../unattended-lines'

// The FX retry reads Riksbanken; no rate here, so a non-SEK order without one stays unresolved.
vi.mock('@/lib/currency/riksbanken', () => ({ fetchExchangeRate: vi.fn(async () => null) }))

const COMPANY = 'company-1'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

function order(overrides: Partial<WebshopOrder> = {}): WebshopOrder {
  return {
    id: 'order-1',
    company_id: COMPANY,
    platform: 'shopify',
    store_scope: 'butik.myshopify.com',
    store_label: 'Butiken',
    row_type: 'order',
    parent_order_id: null,
    order_number: '#1001',
    status: 'paid',
    is_paid: true,
    order_date: '2026-10-14',
    paid_date: '2026-10-14',
    currency: 'SEK',
    total: 125,
    total_tax: 25,
    total_sek: 125,
    exchange_rate: 1,
    vat_breakdown: [{ rate: 25, net: 100, tax: 25 }],
    line_items: [],
    customer_country: 'SE',
    payment_method: 'shopify_payments',
    payment_method_title: 'shopify_payments',
    journal_entry_id: null,
    invoice_id: null,
    manually_booked_at: null,
    legacy_transaction_id: null,
    ...overrides,
  } as WebshopOrder
}

function derive(o: WebshopOrder, settings: Partial<WebshopStoreSettings> | null = null, extra = {}) {
  const db = createFakeDb({ webshop_orders: [o as unknown as Record<string, unknown>] })
  return deriveUnattendedOrderLines({
    supabase: db.client as never,
    companyId: COMPANY,
    order: o,
    settings: settings as WebshopStoreSettings | null,
    log,
    ...extra,
  })
}

describe('deriveUnattendedOrderLines', () => {
  it('derives the order\'s balanced lines', async () => {
    const outcome = await derive(order())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1686', 125, 0],
      ['3001', 0, 100],
      ['2611', 0, 25],
    ])
  })

  it.each([
    ['a booked order', order({ journal_entry_id: 'je-1' }), 'WEBSHOP_ORDER_ALREADY_BOOKED'],
    ['an unpaid order', order({ is_paid: false }), 'WEBSHOP_ORDER_NOT_PAID'],
    ['an order without a VAT split', order({ vat_breakdown: [] }), 'WEBSHOP_ORDER_VAT_BREAKDOWN_MISSING'],
    [
      'a non-Swedish rate on the Swedish accounts',
      order({ vat_breakdown: [{ rate: 19, net: 100, tax: 19 }], total: 119, total_tax: 19, total_sek: 119 }),
      'WEBSHOP_ORDER_UNSUPPORTED_VAT_RATE',
    ],
    [
      'a gross total that does not match the split',
      order({ total: 130, total_sek: 130 }),
      'WEBSHOP_ORDER_RESIDUAL_TOO_LARGE',
    ],
    ['a non-SEK order without a rate', order({ currency: 'XXX', total_sek: null, exchange_rate: null }), 'WEBSHOP_ORDER_FX_UNRESOLVED'],
    ['an order the store cancelled with nothing refunded', order({ status: 'cancelled', refunded_total: 0 }), 'WEBSHOP_ORDER_CANCELLED_IN_STORE'],
    [
      'an order voided on the Orders page',
      order({ status: 'cancelled', refunded_total: 0, manually_booked_at: '2026-11-20T10:00:00Z', manually_voided: true }),
      'WEBSHOP_ORDER_VOIDED',
    ],
    ['an order marked as booked outside', order({ manually_booked_at: '2026-11-20T10:00:00Z' }), 'WEBSHOP_ORDER_MANUALLY_BOOKED'],
    ['an order a person hid', order({ hidden_at: '2026-11-29T10:00:00Z' }), 'WEBSHOP_ORDER_HIDDEN'],
  ])('refuses %s', async (_label, o, code) => {
    expect(await derive(o, null, { persistFx: false })).toMatchObject({ ok: false, code })
  })

  it('refuses a refund whose order was voided: the store refunded money after the void', async () => {
    const parent = order({ id: 'order-0', status: 'cancelled', refunded_total: 125, manually_booked_at: '2026-11-20T10:00:00Z', manually_voided: true })
    const refund = order({ id: 'refund-1', row_type: 'refund', parent_order_id: 'order-0', status: 'refund', total: -125, total_tax: -25, total_sek: -125 })
    const db = createFakeDb({ webshop_orders: [parent, refund] as unknown as Record<string, unknown>[] })
    const outcome = await deriveUnattendedOrderLines({ supabase: db.client as never, companyId: COMPANY, order: refund, settings: null, log })
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_REFUND_PARENT_VOIDED' })
  })

  it('lets no refund through when its order cannot be read', async () => {
    const refund = order({ id: 'refund-1', row_type: 'refund', parent_order_id: 'order-0', status: 'refund', total: -125, total_tax: -25, total_sek: -125 })
    const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: null, error: { message: 'timeout' } }) }
    const supabase = { from: () => chain }
    const outcome = await deriveUnattendedOrderLines({ supabase: supabase as never, companyId: COMPANY, order: refund, settings: null, log })
    expect(outcome).toMatchObject({ ok: false, code: null })
    expect(String((outcome as { error: unknown }).error)).toContain('refund parent lookup failed')
  })

  describe('a refund books on the accounts its order was booked on', () => {
    // A refund reverses the order's booking on the same revenue and VAT
    // accounts (swedish-daily-bookkeeping, payment-providers §10).
    const ossRules = [
      { country: 'DE', vat_rate: null, mode: 'accounts', revenue_account: '3106', vat_account: '2670' },
    ] as WebshopStoreSettings['country_account_rules']
    const bookedOrder = (accounts: string[], over: Partial<WebshopOrder> = {}) => ({
      parent: order({ id: 'order-0', journal_entry_id: 'je-0', customer_country: 'DE', ...over }),
      entries: [{ id: 'je-0', company_id: COMPANY, status: 'posted', reversed_by_id: null }],
      lines: ['1686', ...accounts].map((account_number, i) => ({ id: `line-${i}`, journal_entry_id: 'je-0', account_number })),
    })
    const refundOf = (over: Partial<WebshopOrder> = {}) =>
      order({
        id: 'refund-1', row_type: 'refund', parent_order_id: 'order-0', status: 'refund',
        total: -125, total_tax: -25, total_sek: -125, customer_country: 'DE', ...over,
      })
    async function deriveRefund(refund: WebshopOrder, booked: ReturnType<typeof bookedOrder>, extra: Partial<WebshopStoreSettings> = {}) {
      const db = createFakeDb({
        webshop_orders: [booked.parent, refund] as unknown as Record<string, unknown>[],
        journal_entries: booked.entries,
        journal_entry_lines: booked.lines,
      })
      return deriveUnattendedOrderLines({
        supabase: db.client as never,
        companyId: COMPANY,
        order: refund,
        settings: { country_account_rules: ossRules, ...extra } as WebshopStoreSettings,
        log,
      })
    }
    const accountsOf = (outcome: Awaited<ReturnType<typeof deriveRefund>>) =>
      outcome.ok ? outcome.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount]) : outcome

    it("routes a WooCommerce refund on the country its order was booked on, not the refund row's", async () => {
      // The order was booked on its billing country before the sync read the
      // shipping address (3001/2611); its refund row carries the shipping
      // country, which the store's OSS rule would route to 3106/2670.
      const booked = bookedOrder(['3001', '2611'], { platform: 'woocommerce', customer_country_taxed: false })
      const refund = refundOf({ platform: 'woocommerce', customer_country_taxed: true })
      expect(accountsOf(await deriveRefund(refund, booked))).toEqual([
        ['1686', 0, 125],
        ['3001', 100, 0],
        ['2611', 25, 0],
      ])
    })

    it('refuses a refund that today\'s rules would book on accounts its order was not booked on', async () => {
      // A Shopify order to Germany booked on 3001/2611 before the store chose
      // OSS accounts: its refund must not reverse VAT on 2670 that was never booked.
      const outcome = await deriveRefund(refundOf(), bookedOrder(['3001', '2611']))
      expect(outcome).toMatchObject({
        ok: false,
        code: 'WEBSHOP_ORDER_REFUND_ACCOUNTS_DIFFER',
        details: { parent_order_id: 'order-0', journal_entry_id: 'je-0', accounts: ['2670', '3106'] },
      })
    })

    it('leaves the refund of an order booked here to a person when the store does not book the method here', async () => {
      // The setting names no account: 1686 would not take back the sale on 1930.
      const outcome = await deriveRefund(refundOf(), bookedOrder(['1930', '3106', '2670']), {
        payment_method_account_map: { shopify_payments: { mode: 'not_booked' } },
      })
      expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD' })
    })

    it('refuses a refund by another method of an order the store does not book here', async () => {
      const hidden = bookedOrder([], { journal_entry_id: null, hidden_at: '2026-12-01T10:00:00Z', hidden_by_payment_method: true })
      const outcome = await deriveRefund(refundOf({ payment_method: 'cash' }), hidden, {
        payment_method_account_map: { shopify_payments: { mode: 'not_booked' } },
      })
      expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD' })
    })

    it('books a refund on the accounts its order was booked on, as before', async () => {
      expect(accountsOf(await deriveRefund(refundOf(), bookedOrder(['3106', '2670'])))).toEqual([
        ['1686', 0, 125],
        ['3106', 100, 0],
        ['2670', 25, 0],
      ])
    })
  })

  it('books a cancelled order the store refunded money on, like any other: its refund row books against it', async () => {
    const outcome = await derive(order({ status: 'cancelled', refunded_total: 125 }))
    expect(outcome.ok).toBe(true)
  })

  it('refuses a payment method the store sends through the invoice flow', async () => {
    const settings = { payment_method_account_map: { shopify_payments: { mode: 'invoice' } } }
    expect(await derive(order(), settings as never)).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_INVOICE_MODE_METHOD' })
  })

  it('refuses a payment method the store does not book here, also with an account chosen', async () => {
    // Shown again by a person, or its verifikat reversed: the till's daily
    // report may hold the sale, and a second verifikat would double it.
    const settings = { payment_method_account_map: { shopify_payments: { mode: 'not_booked' } } }
    const refusal = { ok: false, code: 'WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD' }
    expect(await derive(order(), settings as never)).toMatchObject(refusal)
    expect(await derive(order(), settings as never, { paymentAccount: '1930' })).toMatchObject(refusal)
  })

  it('names that reason first: every other one says to book the order individually', async () => {
    const alone = {
      country_account_rules: [
        { country: 'DE', vat_rate: null, mode: 'accounts', revenue_account: '3106', vat_account: '2670' },
      ],
    }
    const settings = { ...alone, payment_method_account_map: { shopify_payments: { mode: 'not_booked' } } }
    for (const [row, otherwise] of [
      [order({ vat_breakdown: [], line_items: [] }), 'WEBSHOP_ORDER_VAT_BREAKDOWN_MISSING'],
      [order({ customer_country: null }), 'WEBSHOP_ORDER_COUNTRY_UNKNOWN'],
      [order({ status: 'cancelled', refunded_total: 0 }), 'WEBSHOP_ORDER_CANCELLED_IN_STORE'],
    ] as const) {
      expect(await derive(row, alone as never)).toMatchObject({ ok: false, code: otherwise })
      expect(await derive(row, settings as never)).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_NOT_BOOKED_HERE_METHOD' })
    }
  })

  it('refuses a 0 % template account the order\'s country contradicts', async () => {
    // WooCommerce: Shopify's country rules would refuse an unrouted DE order first.
    const o = order({ platform: 'woocommerce', customer_country: 'DE', total: 100, total_tax: 0, total_sek: 100, vat_breakdown: [{ rate: 0, net: 100, tax: 0 }] })
    const outcome = await derive(o, null, {
      revenueAccounts: { 0: '3105' },
      zeroRate: { account: '3105', box: '36', contradicted: (country: string) => country === 'DE' },
    })
    expect(outcome).toMatchObject({ ok: false, code: 'WEBSHOP_ORDER_ZERO_RATE_CONTEXT_MISMATCH', details: { customer_country: 'DE' } })
  })

  // Swedish VAT on EU sales on an account of their own, and a Sverige row on
  // another (crm#1449). The bulk sweep and the day booking both derive here,
  // so this pins both doors: an order to Sweden never takes the EU row's
  // account, and one to another EU country never takes the Sverige row's.
  describe('a store that books Sweden and the EU on accounts of their own', () => {
    const rules = [
      { country: 'EU', vat_rate: null, mode: 'swedish', revenue_account: '3012' },
      { country: 'NON_EU', vat_rate: 0, mode: 'accounts', revenue_account: '3105', vat_account: null },
      { country: 'SE', vat_rate: null, mode: 'swedish', revenue_account: '3011' },
    ] as WebshopStoreSettings['country_account_rules']
    const accounts = (outcome: Awaited<ReturnType<typeof derive>>) =>
      outcome.ok ? outcome.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount]) : outcome

    it('books an order to Sweden on the Sverige row, not the EU row', async () => {
      expect(accounts(await derive(order(), { country_account_rules: rules }))).toEqual([
        ['1686', 125, 0],
        ['3011', 0, 100],
        ['2611', 0, 25],
      ])
    })

    it('books an order to another EU country on the EU row with Swedish output VAT', async () => {
      expect(accounts(await derive(order({ customer_country: 'DK' }), { country_account_rules: rules }))).toEqual([
        ['1686', 125, 0],
        ['3012', 0, 100],
        ['2611', 0, 25],
      ])
    })

    it('keeps an order to Sweden on the default account when the store has no Sverige row', async () => {
      const euOnly = rules.filter((rule) => rule.country !== 'SE')
      expect(accounts(await derive(order(), { country_account_rules: euOnly }))).toEqual([
        ['1686', 125, 0],
        ['3001', 0, 100],
        ['2611', 0, 25],
      ])
    })
  })
})
