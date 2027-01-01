import { describe, it, expect } from 'vitest'
import {
  buildOrderBooking,
  buildOrderBookingLines,
  fallbackVatBreakdown,
  orderBookingDescription,
  orderDialogVoucherSeries,
  rememberPaymentAccount,
  resolveBookingWarnings,
  resolvePaymentAccount,
  DEFAULT_PAYMENT_ACCOUNT,
  WEBSHOP_PREFILL_ACCOUNTS,
} from '../booking-lines'
import type { CreateJournalEntryLineInput, WebshopStoreSettings } from '@/types'

import { roundOre as round } from '@/lib/money'

function sumDebits(lines: CreateJournalEntryLineInput[]): number {
  return round(lines.reduce((sum, l) => sum + l.debit_amount, 0))
}
function sumCredits(lines: CreateJournalEntryLineInput[]): number {
  return round(lines.reduce((sum, l) => sum + l.credit_amount, 0))
}
function lineFor(lines: CreateJournalEntryLineInput[], account: string) {
  return lines.find((l) => l.account_number === account)
}

const settings: WebshopStoreSettings = {
  id: 's1',
  company_id: 'c1',
  user_id: 'u1',
  platform: 'woocommerce',
  store_scope: 'butik.example.se',
  payment_method_account_map: {
    swish: { mode: 'book', account: '1930' },
    klarna_payments: { mode: 'book', account: '1580' },
    bacs: { mode: 'invoice' },
  },
  country_account_rules: [],
  created_at: '',
  updated_at: '',
}

function makeOrder(overrides: Record<string, unknown> = {}) {
  return {
    row_type: 'order' as const,
    order_number: '1042',
    payment_method: 'swish',
    payment_method_title: 'Swish',
    currency: 'SEK',
    total: 500,
    total_tax: 100,
    total_sek: 500,
    exchange_rate: 1,
    vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
    ...overrides,
  }
}

describe('resolvePaymentAccount', () => {
  it('resolves a mapped book-mode account', () => {
    expect(resolvePaymentAccount(makeOrder(), settings)).toEqual({
      account: '1930',
      invoiceMode: false,
      notBookedHere: false,
      mapped: true,
      voucherSeries: null,
    })
  })

  it('names the series the store books the method in, one letter A-Z only', () => {
    const withSeries = (voucher_series: unknown) =>
      ({
        payment_method_account_map: { kco: { mode: 'book', account: '1515', voucher_series } },
      }) as unknown as Pick<WebshopStoreSettings, 'payment_method_account_map'>
    expect(resolvePaymentAccount(makeOrder({ payment_method: 'kco' }), withSeries('T'))).toEqual({
      account: '1515',
      invoiceMode: false,
      notBookedHere: false,
      mapped: true,
      voucherSeries: 'T',
    })
    expect(resolvePaymentAccount(makeOrder({ payment_method: 'kco' }), withSeries(null)).voucherSeries).toBeNull()
    expect(resolvePaymentAccount(makeOrder({ payment_method: 'kco' }), withSeries('AB')).voucherSeries).toBeNull()
    expect(resolvePaymentAccount(makeOrder({ payment_method: 'kco' }), withSeries('t')).voucherSeries).toBeNull()
    // Faktureras and unmapped methods have no series of their own.
    expect(resolvePaymentAccount(makeOrder({ payment_method: 'bacs' }), settings).voucherSeries).toBeNull()
    expect(resolvePaymentAccount(makeOrder({ payment_method: 'stripe' }), settings).voucherSeries).toBeNull()
  })

  it('flags invoice-mode methods', () => {
    const result = resolvePaymentAccount(makeOrder({ payment_method: 'bacs' }), settings)
    expect(result.invoiceMode).toBe(true)
    expect(result.notBookedHere).toBe(false)
  })

  it('falls back to the 1686 clearing account when unmapped or without settings', () => {
    expect(resolvePaymentAccount(makeOrder({ payment_method: 'stripe' }), settings).account).toBe(
      DEFAULT_PAYMENT_ACCOUNT,
    )
    expect(resolvePaymentAccount(makeOrder(), null).account).toBe(DEFAULT_PAYMENT_ACCOUNT)
    expect(resolvePaymentAccount(makeOrder({ payment_method: null }), settings).mapped).toBe(false)
  })

  it('books an order of a Bokförs inte här method, shown again by a person, on the default account', () => {
    expect(
      resolvePaymentAccount(makeOrder({ payment_method: 'till_card' }), {
        payment_method_account_map: { till_card: { mode: 'not_booked' } },
      }),
    ).toEqual({
      account: DEFAULT_PAYMENT_ACCOUNT,
      invoiceMode: false,
      notBookedHere: true,
      mapped: true,
      voucherSeries: null,
    })
  })

  it('defaults to BAS 1686, the card/PSP receivable, not the 1680 parent', () => {
    expect(DEFAULT_PAYMENT_ACCOUNT).toBe('1686')
  })
})

describe('orderDialogVoucherSeries', () => {
  const withSeries: Pick<WebshopStoreSettings, 'payment_method_account_map'> = {
    payment_method_account_map: {
      swish: { mode: 'book', account: '1930', voucher_series: 'S' },
      kco: { mode: 'book', account: '1515' },
      bacs: { mode: 'invoice' },
    },
  }
  const order = (payment_method: string | null, journal_entry_id: string | null = null) => ({
    payment_method,
    journal_entry_id,
  })

  it("opens an order never booked on its store's series for the payment method", () => {
    expect(orderDialogVoucherSeries(order('swish'), withSeries)).toBe('S')
  })

  it("leaves the company's series when the store names none, the method is Faktureras or unmapped, or there are no settings", () => {
    expect(orderDialogVoucherSeries(order('kco'), withSeries)).toBeUndefined()
    expect(orderDialogVoucherSeries(order('bacs'), withSeries)).toBeUndefined()
    expect(orderDialogVoucherSeries(order('stripe'), withSeries)).toBeUndefined()
    expect(orderDialogVoucherSeries(order(null), withSeries)).toBeUndefined()
    expect(orderDialogVoucherSeries(order('swish'), null)).toBeUndefined()
  })

  it("never names the store's series for an order a storno released: it books again in the reversed verifikat's series", () => {
    expect(orderDialogVoucherSeries(order('swish', 'je-reversed'), withSeries)).toBeUndefined()
  })
})

describe('rememberPaymentAccount', () => {
  it("keeps the method's series when Kom ihåg konto saves a new account", () => {
    const map = {
      swish: { mode: 'book' as const, account: '1930', voucher_series: 'S' },
      kco: { mode: 'book' as const, account: '1515', voucher_series: 'K' },
    }
    expect(rememberPaymentAccount(map, 'swish', '1940')).toEqual({
      swish: { mode: 'book', account: '1940', voucher_series: 'S' },
      kco: { mode: 'book', account: '1515', voucher_series: 'K' },
    })
    // The map it was given is not changed.
    expect(map.swish.account).toBe('1930')
  })

  it('makes a Faktureras or unmapped method a plain book policy, and starts a map when the store has none', () => {
    expect(rememberPaymentAccount(settings.payment_method_account_map, 'bacs', '1580').bacs).toEqual({
      mode: 'book',
      account: '1580',
    })
    expect(rememberPaymentAccount(settings.payment_method_account_map, 'stripe', '1686').stripe).toEqual({
      mode: 'book',
      account: '1686',
    })
    expect(rememberPaymentAccount(undefined, 'swish', '1930')).toEqual({ swish: { mode: 'book', account: '1930' } })
  })
})

describe('WEBSHOP_PREFILL_ACCOUNTS', () => {
  it('covers every account the builder can emit', () => {
    // Guards the ensure-accounts contract: an account the prefill emits but
    // this set omits would resurface as AccountsNotInChartError in booking.
    const emitted = new Set<string>()
    for (const rate of [25, 12, 6, 0]) {
      for (const lineSet of [
        buildOrderBookingLines({
          order: makeOrder({
            total: 100.01,
            total_tax: rate === 0 ? 0 : 20,
            vat_breakdown: [{ rate, net: 80, tax: rate === 0 ? 0 : 20 }],
          }),
          settings: null,
        }),
      ]) {
        for (const line of lineSet) emitted.add(line.account_number)
      }
    }
    for (const account of emitted) {
      expect(WEBSHOP_PREFILL_ACCOUNTS).toContain(account)
    }
    // The residual account is only reachable through rounding drift; assert
    // it explicitly so the set never silently loses it.
    expect(WEBSHOP_PREFILL_ACCOUNTS).toContain('3740')
    expect(WEBSHOP_PREFILL_ACCOUNTS).toContain('3004')
  })
})

describe('fallbackVatBreakdown', () => {
  const item = (total: number, total_tax: number, vat_rate: number | null) => ({
    name: 'Vara',
    quantity: 1,
    total,
    total_tax,
    vat_rate,
  })

  it('splits a 25 % and 6 % order by its lines, where the tax/net ratio reads as 12 %', () => {
    // 60 net at 25 % and 130 net at 6 %: 22.80 of VAT on 190 net, exactly 12 %.
    const order = { total: 212.8, total_tax: 22.8, line_items: [item(60, 15, 25), item(130, 7.8, 6)] }
    expect(fallbackVatBreakdown(order)).toEqual([
      { rate: 25, net: 60, tax: 15 },
      { rate: 6, net: 130, tax: 7.8 },
    ])
  })

  it("books one rate on the order's own totals, the VAT the store charged", () => {
    // A row's VAT is rounded on its own: the store charged 6.67, the rows sum 6.68.
    const order = { total: 33.37, total_tax: 6.67, line_items: [item(13.35, 3.34, 25), item(13.35, 3.34, 25)] }
    expect(fallbackVatBreakdown(order)).toEqual([{ rate: 25, net: 26.7, tax: 6.67 }])
  })

  it("takes a rate the lines name that is not Swedish, for the country rules and the warnings", () => {
    const order = { total: 120, total_tax: 20, line_items: [item(100, 20, 20)] }
    expect(fallbackVatBreakdown(order)).toEqual([{ rate: 20, net: 100, tax: 20 }])
  })

  it("gives a refund's negative lines as magnitudes, a discount line signed against them", () => {
    const refund = {
      total: -212.8,
      total_tax: -22.8,
      line_items: [item(-80, -20, 25), item(20, 5, 25), item(-130, -7.8, 6)],
    }
    expect(fallbackVatBreakdown(refund)).toEqual([
      { rate: 25, net: 60, tax: 15 },
      { rate: 6, net: 130, tax: 7.8 },
    ])
  })

  it('guesses no rate when the lines cannot give one', () => {
    // No lines: the tax/net ratio of 20 % is no longer read as 25 %.
    expect(fallbackVatBreakdown({ total: 600, total_tax: 100 })).toEqual([])
    expect(fallbackVatBreakdown({ total: 112, total_tax: 12, line_items: [] })).toEqual([])
    // A line without a rate.
    expect(fallbackVatBreakdown({ total: 125, total_tax: 25, line_items: [item(100, 25, null)] })).toEqual([])
    // Lines that do not make up the order.
    expect(fallbackVatBreakdown({ total: 250, total_tax: 50, line_items: [item(100, 25, 25)] })).toEqual([])
    // Lines whose VAT is not the order's.
    expect(fallbackVatBreakdown({ total: 125, total_tax: 25, line_items: [item(110, 15, 12)] })).toEqual([])
    // A 0 % line with VAT on it.
    expect(fallbackVatBreakdown({ total: 125, total_tax: 25, line_items: [item(100, 25, 0)] })).toEqual([])
  })

  it('returns a 0% bucket for tax-free totals', () => {
    expect(fallbackVatBreakdown({ total: 300, total_tax: 0 })).toEqual([{ rate: 0, net: 300, tax: 0 }])
    expect(fallbackVatBreakdown({ total: -300, total_tax: 0, line_items: [] })).toEqual([
      { rate: 0, net: 300, tax: 0 },
    ])
  })
})

describe('buildOrderBookingLines', () => {
  it('books a SEK 25% order: gross to mapped account, net to 3001, VAT to 2611', () => {
    const lines = buildOrderBookingLines({ order: makeOrder(), settings })
    expect(lines).toHaveLength(3)
    expect(lineFor(lines, '1930')).toMatchObject({ debit_amount: 500, credit_amount: 0 })
    expect(lineFor(lines, '3001')).toMatchObject({ debit_amount: 0, credit_amount: 400 })
    expect(lineFor(lines, '2611')).toMatchObject({ debit_amount: 0, credit_amount: 100 })
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('splits mixed VAT rates across 3001/3002/3003 + 2611/2621/2631', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        total: 723,
        total_tax: 87,
        total_sek: 723,
        vat_breakdown: [
          { rate: 25, net: 300, tax: 75 },
          { rate: 12, net: 100, tax: 12 },
          { rate: 6, net: 200, tax: 12 },
          { rate: 0, net: 24, tax: 0 },
        ],
      }),
      settings,
    })
    expect(lineFor(lines, '3001')?.credit_amount).toBe(300)
    expect(lineFor(lines, '3002')?.credit_amount).toBe(100)
    expect(lineFor(lines, '3003')?.credit_amount).toBe(200)
    expect(lineFor(lines, '3004')?.credit_amount).toBe(24)
    expect(lineFor(lines, '2611')?.credit_amount).toBe(75)
    expect(lineFor(lines, '2621')?.credit_amount).toBe(12)
    expect(lineFor(lines, '2631')?.credit_amount).toBe(12)
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('sends rounding residual to 3740 and stays balanced', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        total: 500.05,
        total_sek: 500.05,
        vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
      }),
      settings,
    })
    expect(lineFor(lines, '3740')?.credit_amount).toBe(0.05)
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  describe('a gap between the gross total and the VAT buckets (crm#1993)', () => {
    const accountLines = (lines: CreateJournalEntryLineInput[]) =>
      lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])

    it('keeps a gap within the residual limit on 3740', () => {
      const { lines, gap } = buildOrderBooking({
        order: makeOrder({ total: 500.4, total_sek: 500.4 }),
        settings,
      })
      expect(gap).toBeNull()
      expect(lineFor(lines, '3740')).toMatchObject({ debit_amount: 0, credit_amount: 0.4 })
      expect(sumDebits(lines)).toBe(sumCredits(lines))
    })

    it('books a refund\'s untaxed shipping part at the order\'s one rate, never on 3740', () => {
      const { lines, gap } = buildOrderBooking({
        order: makeOrder({
          row_type: 'refund',
          total: -768,
          total_tax: -146,
          total_sek: -768,
          vat_breakdown: [{ rate: 25, net: 583, tax: 146 }],
        }),
        settings,
      })
      expect(gap).toEqual({ amount: 39, booked: 'shipping' })
      expect(accountLines(lines)).toEqual([
        ['1930', 0, 768],
        ['3001', 583, 0],
        ['2611', 146, 0],
        ['3001', 31.2, 0],
        ['2611', 7.8, 0],
      ])
      expect(lineFor(lines, '3740')).toBeUndefined()
      expect(sumDebits(lines)).toBe(768)
      expect(sumCredits(lines)).toBe(768)
    })

    it('splits the gap of a foreign-currency order in that currency', () => {
      const { lines, gap } = buildOrderBooking({
        order: makeOrder({
          currency: 'EUR',
          total: 110,
          total_tax: 20,
          total_sek: 1100,
          exchange_rate: 10,
          vat_breakdown: [{ rate: 25, net: 80, tax: 20 }],
        }),
        settings,
      })
      expect(gap).toEqual({ amount: 100, booked: 'shipping' })
      expect(lines.slice(3)).toEqual([
        expect.objectContaining({ account_number: '3001', credit_amount: 80, amount_in_currency: 8, currency: 'EUR' }),
        expect.objectContaining({ account_number: '2611', credit_amount: 20, amount_in_currency: 2, currency: 'EUR' }),
      ])
      expect(sumDebits(lines)).toBe(sumCredits(lines))
    })

    it('leaves the gap of a two-rate order out, with nothing on 3740', () => {
      const { lines, gap } = buildOrderBooking({
        order: makeOrder({
          total: 700,
          total_tax: 112,
          total_sek: 700,
          vat_breakdown: [
            { rate: 25, net: 400, tax: 100 },
            { rate: 12, net: 100, tax: 12 },
          ],
        }),
        settings,
      })
      expect(gap).toEqual({ amount: 88, booked: null })
      expect(accountLines(lines)).toEqual([
        ['1930', 700, 0],
        ['3001', 0, 400],
        ['2611', 0, 100],
        ['3002', 0, 100],
        ['2621', 0, 12],
      ])
      expect(round(sumDebits(lines) - sumCredits(lines))).toBe(88)
    })

    it('leaves out a gap where the buckets exceed the gross: no missing shipping makes the gross smaller', () => {
      const { lines, gap } = buildOrderBooking({
        order: makeOrder({ total: 400, total_sek: 400 }),
        settings,
      })
      expect(gap).toEqual({ amount: -100, booked: null })
      expect(lineFor(lines, '3740')).toBeUndefined()
      expect(lines).toHaveLength(3)
    })
  })

  it('mirrors refund rows: credit the payment account, debit revenue and VAT', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        row_type: 'refund',
        total: -500,
        total_tax: -100,
        total_sek: -500,
        vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
      }),
      settings,
    })
    expect(lineFor(lines, '1930')).toMatchObject({ debit_amount: 0, credit_amount: 500 })
    expect(lineFor(lines, '3001')).toMatchObject({ debit_amount: 400, credit_amount: 0 })
    expect(lineFor(lines, '2611')).toMatchObject({ debit_amount: 100, credit_amount: 0 })
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('books non-SEK orders in SEK with currency metadata on money lines only', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        currency: 'EUR',
        total: 100,
        total_tax: 20,
        total_sek: 1153,
        exchange_rate: 11.53,
        vat_breakdown: [{ rate: 25, net: 80, tax: 20 }],
      }),
      settings,
    })
    const gross = lineFor(lines, '1930')
    expect(gross).toMatchObject({
      debit_amount: 1153,
      currency: 'EUR',
      amount_in_currency: 100,
      exchange_rate: 11.53,
    })
    expect(lineFor(lines, '3001')).toMatchObject({
      credit_amount: round(80 * 11.53),
      amount_in_currency: 80,
    })
    const rounding = lineFor(lines, '3740')
    if (rounding) expect(rounding.currency).toBeUndefined()
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('honors an explicit payment-account override from the dialog', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder(),
      settings,
      paymentAccount: '1686',
    })
    expect(lineFor(lines, '1686')?.debit_amount).toBe(500)
  })

  it("books the order lines' split when the sync produced no breakdown", () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        total: 212.8,
        total_tax: 22.8,
        total_sek: 212.8,
        vat_breakdown: [],
        line_items: [
          { name: 'Kopp', quantity: 1, total: 60, total_tax: 15, vat_rate: 25 },
          { name: 'Bok', quantity: 1, total: 130, total_tax: 7.8, vat_rate: 6 },
        ],
      }),
      settings,
    })
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1930', 212.8, 0],
      ['3001', 0, 60],
      ['2611', 0, 15],
      ['3003', 0, 130],
      ['2631', 0, 7.8],
    ])
  })

  it('leaves revenue and VAT to the person when neither breakdown nor lines give the rate', () => {
    const booking = buildOrderBooking({
      order: makeOrder({ vat_breakdown: [], line_items: [] }),
      settings,
    })
    expect(booking.lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1930', 500, 0],
    ])
    expect(booking.gap).toEqual({ amount: 500, booked: null })
  })

  it('books a NEGATIVE discount bucket on the opposite side, never abs-flipped', () => {
    // Gift-card/discount plugin: 25% product 500+125, 0% discount -100.
    // The old abs() logic booked C 3004 100 + D 3740 200: balanced, wrong.
    const lines = buildOrderBookingLines({
      order: makeOrder({
        total: 525,
        total_tax: 125,
        total_sek: 525,
        vat_breakdown: [
          { rate: 25, net: 500, tax: 125 },
          { rate: 0, net: -100, tax: 0 },
        ],
      }),
      settings,
    })
    expect(lineFor(lines, '1930')).toMatchObject({ debit_amount: 525 })
    expect(lineFor(lines, '3001')).toMatchObject({ credit_amount: 500 })
    expect(lineFor(lines, '2611')).toMatchObject({ credit_amount: 125 })
    expect(lineFor(lines, '3004')).toMatchObject({ debit_amount: 100, credit_amount: 0 })
    expect(lineFor(lines, '3740')).toBeUndefined()
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('routes revenue per rate through a revenue template, VAT untouched', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        total: 612,
        total_tax: 87,
        total_sek: 612,
        vat_breakdown: [
          { rate: 25, net: 300, tax: 75 },
          { rate: 12, net: 100, tax: 12 },
          { rate: 6, net: 100, tax: 6 },
          { rate: 0, net: 19, tax: 0 },
        ],
      }),
      settings,
      revenueAccounts: { 25: '3041', 12: '3042', 6: '3043', 0: '3100' },
    })
    expect(lineFor(lines, '3041')?.credit_amount).toBe(300)
    expect(lineFor(lines, '3042')?.credit_amount).toBe(100)
    expect(lineFor(lines, '3043')?.credit_amount).toBe(100)
    expect(lineFor(lines, '3100')?.credit_amount).toBe(19)
    // The default accounts must not appear when every rate is templated.
    for (const account of ['3001', '3002', '3003', '3004']) {
      expect(lineFor(lines, account)).toBeUndefined()
    }
    // VAT accounts are always derived from the rate, never templated.
    expect(lineFor(lines, '2611')?.credit_amount).toBe(75)
    expect(lineFor(lines, '2621')?.credit_amount).toBe(12)
    expect(lineFor(lines, '2631')?.credit_amount).toBe(6)
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('falls back to the default revenue account for rates not in the template', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        total: 487,
        total_tax: 87,
        total_sek: 487,
        vat_breakdown: [
          { rate: 25, net: 300, tax: 75 },
          { rate: 12, net: 100, tax: 12 },
        ],
      }),
      settings,
      revenueAccounts: { 25: '3041' },
    })
    expect(lineFor(lines, '3041')?.credit_amount).toBe(300)
    expect(lineFor(lines, '3002')?.credit_amount).toBe(100)
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('mirrors refunds through the revenue template (debit the chosen account)', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({
        row_type: 'refund',
        total: -500,
        total_tax: -100,
        total_sek: -500,
        vat_breakdown: [{ rate: 25, net: 400, tax: 100 }],
      }),
      settings,
      revenueAccounts: { 25: '3041' },
    })
    expect(lineFor(lines, '1930')).toMatchObject({ debit_amount: 0, credit_amount: 500 })
    expect(lineFor(lines, '3041')).toMatchObject({ debit_amount: 400, credit_amount: 0 })
    expect(lineFor(lines, '2611')).toMatchObject({ debit_amount: 100, credit_amount: 0 })
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('throws when a non-SEK order has no resolved SEK amount', () => {
    expect(() =>
      buildOrderBookingLines({
        order: makeOrder({ currency: 'EUR', total_sek: null, exchange_rate: null }),
        settings,
      }),
    ).toThrow(/exchange rate/i)
  })
})

describe('buildOrderBookingLines with country rules (crm#1032)', () => {
  const shopifySettings: WebshopStoreSettings = {
    ...settings,
    platform: 'shopify',
    store_scope: 'minbutik.myshopify.com',
    payment_method_account_map: {},
    country_account_rules: [
      { country: 'EU', vat_rate: null, mode: 'accounts', revenue_account: '3106', vat_account: '2670' },
      { country: 'NON_EU', vat_rate: 0, mode: 'accounts', revenue_account: '3105', vat_account: null },
    ],
  }
  const toCountry = (customer_country: string, overrides: Record<string, unknown> = {}) => ({
    ...makeOrder({ payment_method: 'shopify_payments', ...overrides }),
    platform: 'shopify',
    customer_country,
  })

  it('books each bucket of an order shipped abroad on the rule\'s accounts', () => {
    const lines = buildOrderBookingLines({
      order: toCountry('DE', {
        total: 160,
        total_sek: 160,
        total_tax: 21,
        vat_breakdown: [
          { rate: 19, net: 100, tax: 19 },
          { rate: 7, net: 39, tax: 2 },
        ],
      }),
      settings: shopifySettings,
    })
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1686', 160, 0],
      ['3106', 0, 100],
      ['2670', 0, 19],
      ['3106', 0, 39],
      ['2670', 0, 2],
    ])
    expect(sumDebits(lines)).toBe(sumCredits(lines))
  })

  it('never applies the revenue template to a bucket a rule books', () => {
    const lines = buildOrderBookingLines({
      order: toCountry('DK'),
      settings: shopifySettings,
      revenueAccounts: { 25: '3011' },
    })
    expect(lineFor(lines, '3011')).toBeUndefined()
    expect(lineFor(lines, '3106')?.credit_amount).toBe(400)
  })

  it('keeps the Swedish prefill for a bucket no rule covers, for the user to change', () => {
    // Norway at 25 %: only the 0 % export rule exists.
    const lines = buildOrderBookingLines({ order: toCountry('NO'), settings: shopifySettings })
    expect(lineFor(lines, '3001')?.credit_amount).toBe(400)
    expect(lineFor(lines, '2611')?.credit_amount).toBe(100)
  })

  it('books a VAT-free order outside the EU as export without a VAT line', () => {
    const lines = buildOrderBookingLines({
      order: toCountry('US', { total_tax: 0, vat_breakdown: [{ rate: 0, net: 500, tax: 0 }] }),
      settings: shopifySettings,
    })
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1686', 500, 0],
      ['3105', 0, 500],
    ])
  })

  it('books a VAT-free order outside the EU with nothing to ship as services on 3305 (#88)', () => {
    const vatFree = { total_tax: 0, vat_breakdown: [{ rate: 0, net: 500, tax: 0 }] }
    const lines = buildOrderBookingLines({
      order: toCountry('US', { ...vatFree, ships_nothing: true }),
      settings: shopifySettings,
    })
    expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1686', 500, 0],
      ['3305', 0, 500],
    ])
    // Its refund reverses it on the same account.
    const refund = buildOrderBookingLines({
      order: toCountry('US', {
        ...vatFree,
        row_type: 'refund',
        total: -500,
        total_sek: -500,
        ships_nothing: true,
      }),
      settings: shopifySettings,
    })
    expect(refund.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
      ['1686', 0, 500],
      ['3305', 500, 0],
    ])
  })

  it('ignores the rules for a WooCommerce order (billing country)', () => {
    const lines = buildOrderBookingLines({
      order: makeOrder({ platform: 'woocommerce', customer_country: 'DK' }),
      settings: { ...shopifySettings, platform: 'woocommerce' },
    })
    expect(lineFor(lines, '3001')?.credit_amount).toBe(400)
  })

  it('drops the advisories a rule answers', () => {
    const zeroRateUs = toCountry('US', { total_tax: 0, vat_breakdown: [{ rate: 0, net: 500, tax: 0 }] })
    expect(resolveBookingWarnings(zeroRateUs)).toEqual(['country_not_routed', 'zero_rate_foreign'])
    expect(resolveBookingWarnings(zeroRateUs, shopifySettings)).toEqual([])
    const eurDk = toCountry('DK', { currency: 'EUR' })
    expect(resolveBookingWarnings(eurDk)).toEqual(['country_not_routed', 'foreign_vat'])
    expect(resolveBookingWarnings(eurDk, shopifySettings)).toEqual([])
  })

  it('warns first when a bucket of an order shipped abroad has no rule', () => {
    // Norway at 25 % in SEK: no currency or 0 % hint would fire, so without
    // this the dialog would show Swedish accounts in silence.
    expect(resolveBookingWarnings(toCountry('NO'), shopifySettings)).toEqual(['country_not_routed'])
  })

  it('warns when the suggestion puts a rate Sweden does not have on the 25 % accounts', () => {
    const foreignRate = { vat_breakdown: [{ rate: 19, net: 420.17, tax: 79.83 }], total_tax: 79.83 }
    const swedish = {
      ...shopifySettings,
      country_account_rules: [{ country: 'EU', vat_rate: null, mode: 'swedish' as const }],
    }
    expect(resolveBookingWarnings(toCountry('DE', foreignRate), swedish)).toEqual(['unsupported_vat_rate'])
    expect(resolveBookingWarnings({ ...toCountry('DE', foreignRate), platform: 'zettle' })).toEqual(['unsupported_vat_rate'])
    // A missing country says more, and a rule with its own accounts takes any rate.
    expect(resolveBookingWarnings(toCountry('DE', foreignRate))).toEqual(['country_not_routed', 'unsupported_vat_rate'])
    expect(resolveBookingWarnings(toCountry('DE', foreignRate), shopifySettings)).toEqual([])
  })

  it('warns about an order without a VAT breakdown the same as the prefill books it', () => {
    // No breakdown from the store: the prefill books the 25 % bucket of the
    // order's lines on 3001/2611, so the warning must route that bucket too.
    const lines25 = [{ name: 'Vara', quantity: 1, total: 400, total_tax: 100, vat_rate: 25 }]
    const noSplit = toCountry('NO', { vat_breakdown: [], line_items: lines25 })
    const lines = buildOrderBookingLines({ order: noSplit, settings: shopifySettings })
    expect(lineFor(lines, '3001')?.credit_amount).toBe(400)
    expect(lineFor(lines, '2611')?.credit_amount).toBe(100)
    expect(resolveBookingWarnings(noSplit, shopifySettings)).toEqual(['country_not_routed'])
    expect(resolveBookingWarnings(noSplit)).toEqual(['country_not_routed'])

    // The lines' bucket a rule covers books on the rule's accounts: no hint.
    const dkNoSplit = toCountry('DK', { vat_breakdown: [], line_items: lines25 })
    expect(lineFor(buildOrderBookingLines({ order: dkNoSplit, settings: shopifySettings }), '3106')?.credit_amount).toBe(400)
    expect(resolveBookingWarnings(dkNoSplit, shopifySettings)).toEqual([])
  })

  it('flags a 0 % prefill on an order without a breakdown shipped abroad', () => {
    const usNoSplit = toCountry('US', { total_tax: 0, vat_breakdown: [] })
    // Prefilled on 3004 without rules: both hints apply.
    expect(lineFor(buildOrderBookingLines({ order: usNoSplit }), '3004')?.credit_amount).toBe(500)
    expect(resolveBookingWarnings(usNoSplit)).toEqual(['country_not_routed', 'zero_rate_foreign'])
    // The export rule books it on 3105: neither applies.
    expect(resolveBookingWarnings(usNoSplit, shopifySettings)).toEqual([])
  })

  it('keeps foreign_vat on a non-SEK order without a breakdown even when a rule routes it', () => {
    // The rate is inferred, so the user must check it whatever account it lands on.
    const eurDkNoSplit = toCountry('DK', { currency: 'EUR', vat_breakdown: [] })
    expect(resolveBookingWarnings(eurDkNoSplit, shopifySettings)).toEqual(['foreign_vat'])
  })

  describe("Swedish VAT on EU sales, the store's own revenue account (crm#1449)", () => {
    const swedishSettings = (revenue_account?: string): WebshopStoreSettings => ({
      ...shopifySettings,
      country_account_rules: [
        { country: 'EU', vat_rate: null, mode: 'swedish', ...(revenue_account ? { revenue_account } : {}) },
        { country: 'NON_EU', vat_rate: 0, mode: 'accounts', revenue_account: '3105', vat_account: null },
      ],
    })

    it('books the net on the rule\'s account and the VAT on the Swedish account for the rate', () => {
      const lines = buildOrderBookingLines({ order: toCountry('DE'), settings: swedishSettings('3012') })
      expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['1686', 500, 0],
        ['3012', 0, 400],
        ['2611', 0, 100],
      ])
    })

    it('lets the rule\'s account outrank the bulk revenue template, which keeps Swedish orders', () => {
      const settings = swedishSettings('3012')
      const eu = buildOrderBookingLines({ order: toCountry('DE'), settings, revenueAccounts: { 25: '3011' } })
      expect(lineFor(eu, '3012')?.credit_amount).toBe(400)
      expect(lineFor(eu, '3011')).toBeUndefined()
      const se = buildOrderBookingLines({ order: toCountry('SE'), settings, revenueAccounts: { 25: '3011' } })
      expect(lineFor(se, '3011')?.credit_amount).toBe(400)
    })

    it('keeps the default Swedish accounts, or the template, for a rule without an account', () => {
      const settings = swedishSettings()
      expect(lineFor(buildOrderBookingLines({ order: toCountry('DE'), settings }), '3001')?.credit_amount).toBe(400)
      const templated = buildOrderBookingLines({ order: toCountry('DE'), settings, revenueAccounts: { 25: '3011' } })
      expect(lineFor(templated, '3011')?.credit_amount).toBe(400)
    })

    it('drops the OSS currency hint for an EU order the rule books with Swedish VAT', () => {
      const eurDe = toCountry('DE', { currency: 'EUR', total_sek: 5600, exchange_rate: 11.2 })
      expect(resolveBookingWarnings(eurDe, swedishSettings('3012'))).toEqual([])
      expect(resolveBookingWarnings(eurDe, swedishSettings())).toEqual([])
      // Without a rule the store has not answered the question: the hint stays.
      expect(resolveBookingWarnings(eurDe)).toEqual(['country_not_routed', 'foreign_vat'])
      // A Swedish order in euro is not covered by any rule either.
      expect(resolveBookingWarnings(toCountry('SE', { currency: 'EUR' }), swedishSettings('3012'))).toEqual([
        'foreign_vat',
      ])
    })
  })

  describe("a Sverige row, the store's own sales account for Sweden (crm#1449)", () => {
    // The reporting store's saved rules (Swedish VAT on EU sales, export
    // outside the EU) plus the Sverige row it asked for.
    const storeSettings: WebshopStoreSettings = {
      ...shopifySettings,
      payment_method_account_map: { shopify_payments: { mode: 'book', account: '1686' } },
      country_account_rules: [
        { country: 'EU', vat_rate: null, mode: 'swedish', revenue_account: '3011' },
        { country: 'NON_EU', vat_rate: 0, mode: 'accounts', revenue_account: '3105', vat_account: null },
        { country: 'SE', vat_rate: null, mode: 'swedish', revenue_account: '3011' },
      ],
    }

    it("books an order to Sweden on the row's account and the VAT on the account for the rate", () => {
      // The store's order of 94.50 kr incl. 25 % to Sweden, which booked on 3001 by default.
      const order = toCountry('SE', {
        total: 94.5,
        total_sek: 94.5,
        total_tax: 18.9,
        vat_breakdown: [{ rate: 25, net: 75.6, tax: 18.9 }],
      })
      const lines = buildOrderBookingLines({ order, settings: storeSettings })
      expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['1686', 94.5, 0],
        ['3011', 0, 75.6],
        ['2611', 0, 18.9],
      ])
      expect(resolveBookingWarnings(order, storeSettings)).toEqual([])
    })

    it('outranks the bulk revenue template, which keeps a rate the row does not cover', () => {
      const se25: WebshopStoreSettings = {
        ...shopifySettings,
        country_account_rules: [{ country: 'SE', vat_rate: 25, mode: 'swedish', revenue_account: '3011' }],
      }
      const order = toCountry('SE', {
        total: 556,
        total_sek: 556,
        total_tax: 106,
        vat_breakdown: [
          { rate: 25, net: 400, tax: 100 },
          { rate: 12, net: 50, tax: 6 },
        ],
      })
      const lines = buildOrderBookingLines({ order, settings: se25, revenueAccounts: { 25: '3010', 12: '3022' } })
      expect(lines.map((l) => [l.account_number, l.debit_amount, l.credit_amount])).toEqual([
        ['1686', 556, 0],
        ['3011', 0, 400],
        ['2611', 0, 100],
        ['3022', 0, 50],
        ['2621', 0, 6],
      ])
    })

    it('leaves an order to Sweden on the default accounts in a store without the row', () => {
      // The OSS preset's EU catch-all is the other EU countries, never Sweden.
      const lines = buildOrderBookingLines({ order: toCountry('SE'), settings: shopifySettings })
      expect(lineFor(lines, '3001')?.credit_amount).toBe(400)
      expect(lineFor(lines, '2611')?.credit_amount).toBe(100)
      expect(lineFor(lines, '3106')).toBeUndefined()
    })
  })

  describe('order without a destination country', () => {
    const noCountry = (overrides: Record<string, unknown> = {}) => ({
      ...makeOrder({ payment_method: 'shopify_payments', ...overrides }),
      platform: 'shopify',
      customer_country: null,
    })

    it('warns when the store has country rules, and still prefills the Swedish accounts', () => {
      const order = noCountry()
      expect(resolveBookingWarnings(order, shopifySettings)).toEqual(['country_unknown'])
      const lines = buildOrderBookingLines({ order, settings: shopifySettings })
      expect(lineFor(lines, '3001')?.credit_amount).toBe(400)
      expect(lineFor(lines, '2611')?.credit_amount).toBe(100)
    })

    it('ranks the unknown country before the currency hint', () => {
      expect(resolveBookingWarnings(noCountry({ currency: 'EUR' }), shopifySettings)).toEqual([
        'country_unknown',
        'foreign_vat',
      ])
    })

    it('also warns for an order without a breakdown', () => {
      expect(resolveBookingWarnings(noCountry({ vat_breakdown: [] }), shopifySettings)).toEqual([
        'country_unknown',
      ])
    })

    it('stays quiet for a store without rules or another platform', () => {
      expect(resolveBookingWarnings(noCountry())).toEqual([])
      expect(resolveBookingWarnings(noCountry(), { country_account_rules: [] })).toEqual([])
      expect(
        resolveBookingWarnings({ ...noCountry(), platform: 'zettle' }, shopifySettings),
      ).toEqual([])
    })

    it('warns for a WooCommerce order synced on its billing country, and books it as Swedish', () => {
      // The billing country does not say where the goods went: never routed
      // to Denmark on it, and unknown in a store that sells abroad.
      const order = { ...noCountry(), platform: 'woocommerce', customer_country: 'DK', customer_country_taxed: false }
      expect(resolveBookingWarnings(order, shopifySettings)).toEqual(['country_unknown'])
      const lines = buildOrderBookingLines({ order, settings: shopifySettings })
      expect(lineFor(lines, '3001')?.credit_amount).toBe(400)
      expect(lineFor(lines, '2611')?.credit_amount).toBe(100)
    })

    it('routes a WooCommerce order the sync read the destination of', () => {
      const order = { ...noCountry(), platform: 'woocommerce', customer_country: 'DK', customer_country_taxed: true }
      expect(resolveBookingWarnings(order, shopifySettings)).not.toContain('country_unknown')
      const lines = buildOrderBookingLines({ order, settings: shopifySettings })
      expect(lineFor(lines, '3001')).toBeUndefined()
      expect(lineFor(lines, '2611')).toBeUndefined()
    })
  })
})

describe('resolveBookingWarnings', () => {
  it('flags a 0%-amount to a known non-SE country', () => {
    expect(
      resolveBookingWarnings({
        currency: 'SEK',
        total: 2000,
        total_tax: 0,
        vat_breakdown: [{ rate: 0, net: 2000, tax: 0 }],
        customer_country: 'NO',
      }),
    ).toEqual(['zero_rate_foreign'])
  })

  it('stays quiet for domestic momsfri and unknown countries', () => {
    expect(
      resolveBookingWarnings({
        currency: 'SEK',
        total: 2000,
        total_tax: 0,
        vat_breakdown: [{ rate: 0, net: 2000, tax: 0 }],
        customer_country: 'SE',
      }),
    ).toEqual([])
    expect(
      resolveBookingWarnings({
        currency: 'SEK',
        total: 2000,
        total_tax: 0,
        vat_breakdown: [{ rate: 0, net: 2000, tax: 0 }],
        customer_country: null,
      }),
    ).toEqual([])
  })

  it('flags VAT charged on a non-SEK order (OSS check)', () => {
    expect(
      resolveBookingWarnings({
        currency: 'EUR',
        total: 100,
        total_tax: 20,
        vat_breakdown: [{ rate: 25, net: 80, tax: 20 }],
        customer_country: 'DK',
      }),
    ).toEqual(['foreign_vat'])
  })
})

describe('orderBookingDescription', () => {
  it('labels an order with its payment method', () => {
    expect(
      orderBookingDescription({
        row_type: 'order',
        order_number: '1001',
        payment_method: 'swish',
        payment_method_title: 'Swish',
      }),
    ).toBe('Order 1001 (Swish)')
  })

  it('falls back to the raw method key, then to no method', () => {
    expect(
      orderBookingDescription({
        row_type: 'order',
        order_number: '1001',
        payment_method: 'swish',
        payment_method_title: null,
      }),
    ).toBe('Order 1001 (swish)')
    expect(
      orderBookingDescription({
        row_type: 'order',
        order_number: '1001',
        payment_method: null,
        payment_method_title: null,
      }),
    ).toBe('Order 1001')
  })

  it('labels refunds without the method', () => {
    expect(
      orderBookingDescription({
        row_type: 'refund',
        order_number: '1001',
        payment_method: 'swish',
        payment_method_title: 'Swish',
      }),
    ).toBe('Återbetalning order 1001')
  })
})
