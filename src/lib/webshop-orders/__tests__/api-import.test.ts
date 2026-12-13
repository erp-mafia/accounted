import { describe, it, expect } from 'vitest'
import {
  WebshopOrdersImportSchema,
  apiOrderExternalId,
  apiRefundExternalId,
  checkImport,
  mapImport,
  swedishDayOfImportDate,
  type RefundParent,
  type WebshopOrdersImportInput,
} from '../api-import'
import { orderSupplyOf } from '../country-routing'

type OrderIn = NonNullable<WebshopOrdersImportInput['orders']>[number]
type RefundIn = NonNullable<WebshopOrdersImportInput['refunds']>[number]

function order(overrides: Partial<OrderIn> = {}): OrderIn {
  return {
    order_id: '1042',
    order_number: 'A-1042',
    order_date: '2026-12-01',
    paid: true,
    paid_date: '2026-12-01',
    currency: 'SEK',
    total: 1250,
    taxed_country: 'SE',
    payment_method: 'card',
    vat_breakdown: [{ rate: 25, net: 1000, tax: 250 }],
    ...overrides,
  }
}

function refund(overrides: Partial<RefundIn> = {}): RefundIn {
  return {
    refund_id: 'r-7',
    order_id: '1042',
    refund_date: '2026-12-03',
    total: 625,
    vat_breakdown: [{ rate: 25, net: 500, tax: 125 }],
    ...overrides,
  }
}

function request(overrides: Partial<WebshopOrdersImportInput> = {}): WebshopOrdersImportInput {
  return { store_key: 'exempelbutiken', store_label: 'Exempelbutiken', orders: [order()], ...overrides }
}

/** The rows of a request that passes every check. */
function rowsOf(input: WebshopOrdersImportInput, stored: Map<string, RefundParent> = new Map()) {
  const checked = checkImport(input)
  expect(checked.problems).toEqual([])
  const mapped = mapImport(input, checked, stored)
  expect(mapped.problems).toEqual([])
  expect(mapped.orphans).toEqual([])
  return mapped.rows.map((mappedRow) => mappedRow.row)
}

/** The problems of a request, as [kind, index, code, field]. */
function problemsOf(input: WebshopOrdersImportInput, stored: Map<string, RefundParent> = new Map()) {
  const checked = checkImport(input)
  const mapped = mapImport(input, checked, stored)
  return [...checked.problems, ...mapped.problems].map((p) => [p.kind, p.index, p.code, p.field])
}

describe('the stored keys', () => {
  // FROZEN: these strings are the rows' external_id. A change makes every
  // stored row unfindable, and the next call inserts each order again.
  it('are api_{store_key}_order_{order_id} and api_{store_key}_refund_{refund_id}', () => {
    expect(apiOrderExternalId('exempelbutiken', '1042')).toBe('api_exempelbutiken_order_1042')
    expect(apiRefundExternalId('exempelbutiken', 'r-7')).toBe('api_exempelbutiken_refund_r-7')
  })
})

describe('the request schema', () => {
  const parse = (body: unknown) => WebshopOrdersImportSchema.safeParse(body)

  it('takes a store with orders and refunds', () => {
    expect(parse({ ...request(), refunds: [refund()] }).success).toBe(true)
  })

  it('refuses a store key that is not a slug', () => {
    for (const store_key of ['Exempelbutiken', 'min butik', '', '-butik', 'a'.repeat(64)]) {
      expect(parse({ ...request(), store_key }).success).toBe(false)
    }
    expect(parse({ ...request(), store_key: 'butik.example-1.se' }).success).toBe(true)
  })

  it('refuses an underscore in a store key, so two stores never share a stored id', () => {
    // Store "shop" with order "order_5" and store "shop_order" with order "5" would both be api_shop_order_order_5.
    expect(apiOrderExternalId('shop', 'order_5')).toBe(apiOrderExternalId('shop_order', '5'))
    expect(parse({ ...request(), store_key: 'shop_order' }).success).toBe(false)
    expect(parse({ ...request(), store_key: 'shop', orders: [order({ order_id: 'order_5' })] }).success).toBe(true)
  })

  it('refuses a control character in any text it stores', () => {
    const nul = String.fromCharCode(0)
    const withText = (overrides: Partial<OrderIn>) => parse({ ...request(), orders: [order(overrides)] }).success
    expect(parse({ ...request(), store_label: `Exempel${nul}butiken` }).success).toBe(false)
    expect(parse({ ...request(), source: `egen${nul}butik` }).success).toBe(false)
    expect(withText({ payment_method: `card${nul}` + 'x' })).toBe(false)
    expect(withText({ payment_method_title: `Kort${nul}betalning` })).toBe(false)
    expect(withText({ gateway_reference: `pay${nul}123` })).toBe(false)
    expect(withText({ order_number: `A${nul}1042` })).toBe(false)
    expect(withText({ customer: { name: `Anna${nul}Exempel` } })).toBe(false)
    expect(withText({ customer: { address: { line1: 'Storgatan 1\nBox 2' } } })).toBe(false)
    expect(withText({ customer: { address: { city: `Lund${String.fromCharCode(27)}` + 'a' } } })).toBe(false)
    expect(
      withText({ vat_breakdown: undefined, lines: [{ name: `Tr${nul}öja`, net: 1000, tax: 250, vat_rate: 25 }] }),
    ).toBe(false)
    // Half of a surrogate pair is no character either; a whole pair is.
    expect(withText({ customer: { name: `Anna${String.fromCharCode(0xd83d)}` + 'x' } })).toBe(false)
    expect(withText({ customer: { name: `Anna ${String.fromCodePoint(0x1f600)}` } })).toBe(true)
    // Plain text with spaces and Swedish letters is text.
    expect(withText({ customer: { name: 'Åsa Öberg', address: { line1: 'Storgatan 1, 2 tr' } } })).toBe(true)
  })

  it('lets a refund name the number and currency of its order', () => {
    expect(parse({ ...request(), refunds: [refund({ order_number: '#A-1042', currency: 'SEK' })] }).success).toBe(true)
    expect(parse({ ...request(), refunds: [refund({ order_number: 'A"1042' })] }).success).toBe(false)
  })

  it('requires the taxed country key: a code or an explicit null, never left out', () => {
    const without: Record<string, unknown> = { ...order() }
    delete without.taxed_country
    expect(parse({ ...request(), orders: [without] }).success).toBe(false)
    expect(parse({ ...request(), orders: [order({ taxed_country: null })] }).success).toBe(true)
  })

  it('requires a VAT rate on every line', () => {
    const lines = [{ name: 'Tröja', net: 1000, tax: 250 }]
    expect(parse({ ...request(), orders: [{ ...order({ vat_breakdown: undefined }), lines }] }).success).toBe(false)
  })

  it('refuses a field it does not know, so a misspelt one is never dropped', () => {
    expect(parse({ ...request(), orders: [{ ...order(), ship_nothing: true }] }).success).toBe(false)
    expect(parse({ ...request(), orders: [{ ...order(), exchange_rate: 11.5 }] }).success).toBe(false)
    expect(parse({ ...request(), store: 'exempelbutiken' }).success).toBe(false)
  })

  it('takes an order number as people write it, never one with a quote or a backslash', () => {
    for (const order_number of ['#1042', 'WEB 2026/0042', 'A-1042 (2)', 'Ö-1042, B']) {
      expect(parse({ ...request(), orders: [order({ order_number })] }).success).toBe(true)
    }
    for (const order_number of ['A"1042', 'A\\1042', 'A\n1042', '']) {
      expect(parse({ ...request(), orders: [order({ order_number })] }).success).toBe(false)
    }
  })

  it('refuses an id that is not letters, digits, dot, hyphen or underscore', () => {
    expect(parse({ ...request(), orders: [order({ order_id: 'order 1042' })] }).success).toBe(false)
    expect(parse({ ...request(), orders: [order({ order_id: 'a'.repeat(65) })] }).success).toBe(false)
    expect(parse({ ...request(), orders: [order({ order_id: '5f0c1d2e-9a41-4b7e-8f55-0c1d2e9a41b7' })] }).success).toBe(true)
  })
})

describe('swedishDayOfImportDate', () => {
  it('keeps a calendar day as written', () => {
    expect(swedishDayOfImportDate('2026-12-31')).toEqual({ ok: true, day: '2026-12-31' })
  })

  it('reads a timestamp with an offset as the day it was in Sweden', () => {
    // 23:30 UTC on New Year's Eve is 00:30 on 1 January in Sweden.
    expect(swedishDayOfImportDate('2026-12-31T23:30:00Z')).toEqual({ ok: true, day: '2027-01-01' })
    expect(swedishDayOfImportDate('2026-12-31T23:30:00+01:00')).toEqual({ ok: true, day: '2026-12-31' })
    expect(swedishDayOfImportDate('2026-12-31T23:30:00.250+0100')).toEqual({ ok: true, day: '2026-12-31' })
    // Summer time: 22:30 UTC is 00:30 the next day.
    expect(swedishDayOfImportDate('2026-06-30T22:30Z')).toEqual({ ok: true, day: '2026-07-01' })
    // An evening in New York is the next morning in Sweden.
    expect(swedishDayOfImportDate('2026-12-31T19:00:00-05:00')).toEqual({ ok: true, day: '2027-01-01' })
  })

  it('refuses a timestamp without an offset: it names no instant', () => {
    expect(swedishDayOfImportDate('2026-12-31T23:30:00')).toEqual({ ok: false, code: 'date_without_offset' })
    expect(swedishDayOfImportDate('2026-12-31T23:30')).toEqual({ ok: false, code: 'date_without_offset' })
  })

  it('refuses what is no date', () => {
    for (const value of ['', '31/12/2026', '2026-02-31', '2026-13-01T10:00:00Z', '2026-12-31 23:30:00Z', '0202-12-31']) {
      expect(swedishDayOfImportDate(value)).toEqual({ ok: false, code: 'date_invalid' })
    }
  })
})

describe('an order row', () => {
  it('is stored as an api row of its store, paid, with the taxed country its sender stated', () => {
    const [row] = rowsOf(request({ source: 'egen-butik' }))
    expect(row).toMatchObject({
      platform: 'api',
      store_scope: 'exempelbutiken',
      store_label: 'Exempelbutiken',
      connection_id: null,
      row_type: 'order',
      parent_external_id: null,
      external_id: 'api_exempelbutiken_order_1042',
      platform_order_id: '1042',
      order_number: 'A-1042',
      status: 'paid',
      is_paid: true,
      order_date: '2026-12-01',
      paid_date: '2026-12-01',
      currency: 'SEK',
      total: 1250,
      total_tax: 250,
      vat_breakdown: [{ rate: 25, net: 1000, tax: 250 }],
      line_items: [],
      customer_country: 'SE',
      customer_country_taxed: true,
      ships_nothing: false,
      payment_method: 'card',
      payment_method_title: null,
      gateway_reference: null,
      refunded_total: 0,
    })
  })

  it('names the store by its source when it has no label', () => {
    expect(rowsOf(request({ store_label: undefined, source: 'egen-butik' }))[0].store_label).toBe('egen-butik')
    expect(rowsOf(request({ store_label: undefined }))[0].store_label).toBeNull()
  })

  it('takes the taxed country in any case, and none when the sender states null', () => {
    expect(rowsOf(request({ orders: [order({ taxed_country: 'de' })] }))[0]).toMatchObject({
      customer_country: 'DE',
      customer_country_taxed: true,
    })
    expect(rowsOf(request({ orders: [order({ taxed_country: null })] }))[0]).toMatchObject({
      customer_country: null,
      customer_country_taxed: true,
    })
  })

  it('refuses a taxed country that is no ISO code', () => {
    for (const taxed_country of ['Sverige', 'XX', 'SWE', '']) {
      expect(problemsOf(request({ orders: [order({ taxed_country })] }))).toEqual([
        ['order', 0, 'country_invalid', 'taxed_country'],
      ])
    }
  })

  it('reads its dates as Swedish days: an order placed at 00:30 on 1 January belongs to the new year', () => {
    const [row] = rowsOf(
      request({ orders: [order({ order_date: '2026-12-31T23:30:00Z', paid_date: '2026-12-31T23:31:00Z' })] }),
    )
    expect(row).toMatchObject({ order_date: '2027-01-01', paid_date: '2027-01-01' })
  })

  it('refuses a timestamp without an offset, naming the field', () => {
    expect(problemsOf(request({ orders: [order({ paid_date: '2026-12-31T23:31:00' })] }))).toEqual([
      ['order', 0, 'date_without_offset', 'paid_date'],
    ])
  })

  it('is unpaid without a paid date, and refuses the two that disagree', () => {
    expect(rowsOf(request({ orders: [order({ paid: false, paid_date: undefined })] }))[0]).toMatchObject({
      status: 'unpaid',
      is_paid: false,
      paid_date: null,
    })
    expect(problemsOf(request({ orders: [order({ paid_date: null })] }))).toEqual([
      ['order', 0, 'paid_date_missing', 'paid_date'],
    ])
    expect(problemsOf(request({ orders: [order({ paid: false })] }))).toEqual([
      ['order', 0, 'paid_date_on_unpaid', 'paid_date'],
    ])
  })

  it('carries the status the Orders page voids on when the store cancelled it', () => {
    expect(rowsOf(request({ orders: [order({ status: 'cancelled', refunded_total: 0 })] }))[0]).toMatchObject({
      status: 'cancelled',
      refunded_total: 0,
    })
  })

  it('keeps the buyer, the billing address and a VAT number in the form VIES takes', () => {
    const [row] = rowsOf(
      request({
        orders: [
          order({
            taxed_country: 'DE',
            ships_nothing: true,
            payment_method_title: 'Kortbetalning',
            gateway_reference: 'pay_123',
            refunded_total: 100,
            vat_breakdown: [{ rate: 19, net: 1050.42, tax: 199.58 }],
            customer: {
              name: ' Anna Exempel ',
              company: 'Exempel GmbH',
              email: 'anna@example.com',
              org_number: null,
              vat_number: 'de 123 456 789',
              address: { line1: 'Musterstrasse 1', line2: '', postal_code: '10115', city: 'Berlin', country: 'de' },
            },
          }),
        ],
      }),
    )
    expect(row).toMatchObject({
      customer_name: 'Anna Exempel',
      customer_company: 'Exempel GmbH',
      customer_email: 'anna@example.com',
      customer_orgnr: null,
      customer_vat_number: 'DE123456789',
      customer_address_country: 'DE',
      customer_address_line1: 'Musterstrasse 1',
      customer_address_line2: null,
      customer_postal_code: '10115',
      customer_city: 'Berlin',
      ships_nothing: true,
      payment_method_title: 'Kortbetalning',
      gateway_reference: 'pay_123',
      refunded_total: 100,
    })
  })

  it('states services when its sender says that nothing ships, and neither goods nor services otherwise', () => {
    const supplyOf = (ships_nothing?: boolean) =>
      rowsOf(request({ orders: [order({ ships_nothing })], refunds: [refund()] })).map((row) => orderSupplyOf(row))
    expect(supplyOf(true)).toEqual(['services', 'services'])
    // Left out, the sender never said; false says that something on it ships, not that everything does.
    expect(supplyOf()).toEqual([null, null])
    expect(supplyOf(false)).toEqual([null, null])
  })

  it('refuses a VAT number no member state writes that way', () => {
    expect(problemsOf(request({ orders: [order({ customer: { vat_number: 'DE12' } })] }))).toEqual([
      ['order', 0, 'vat_number_invalid', 'customer.vat_number'],
    ])
  })

  it('refuses a currency that is no three-letter code, and takes one in any case', () => {
    expect(problemsOf(request({ orders: [order({ currency: 'kr' })] }))).toEqual([['order', 0, 'currency_invalid', 'currency']])
    expect(rowsOf(request({ orders: [order({ currency: 'eur' })] }))[0].currency).toBe('EUR')
  })

  it('refuses an order of nothing', () => {
    expect(
      problemsOf(request({ orders: [order({ total: 0, vat_breakdown: [{ rate: 0, net: 0, tax: 0 }] })] })),
    ).toContainEqual(['order', 0, 'total_not_positive', 'total'])
  })

  it('refuses the same order twice in one request', () => {
    expect(problemsOf(request({ orders: [order(), order()] }))).toEqual([['order', 1, 'duplicate_id', 'order_id']])
  })
})

describe('VAT per rate', () => {
  const withLines = (lines: NonNullable<OrderIn['lines']>, total: number, overrides: Partial<OrderIn> = {}) =>
    request({ orders: [order({ vat_breakdown: undefined, lines, total, ...overrides })] })

  it('is added up from the lines, shipping, fees and discounts in the bucket of their rate, highest rate first', () => {
    const [row] = rowsOf(
      withLines(
        [
          { name: 'Bok', quantity: 2, net: 200, tax: 12, vat_rate: 6 },
          { name: 'Tröja', quantity: 1, net: 400, tax: 100, vat_rate: 25 },
          { name: 'Frakt', net: 39.2, tax: 9.8, vat_rate: 25 },
          { name: 'Avgift', net: 10, tax: 2.5, vat_rate: 25 },
          { name: 'Rabatt', net: -40, tax: -10, vat_rate: 25 },
          { name: 'Presentkort', net: 50, tax: 0, vat_rate: 0 },
        ],
        773.5,
      ),
    )
    expect(row.vat_breakdown).toEqual([
      { rate: 25, net: 409.2, tax: 102.3 },
      { rate: 6, net: 200, tax: 12 },
      { rate: 0, net: 50, tax: 0 },
    ])
    expect(row.total_tax).toBe(114.3)
    // The lines are kept as the syncs keep them: net and VAT per line, signed.
    expect(row.line_items).toEqual([
      { name: 'Bok', quantity: 2, total: 200, total_tax: 12, vat_rate: 6 },
      { name: 'Tröja', quantity: 1, total: 400, total_tax: 100, vat_rate: 25 },
      { name: 'Frakt', quantity: 1, total: 39.2, total_tax: 9.8, vat_rate: 25 },
      { name: 'Avgift', quantity: 1, total: 10, total_tax: 2.5, vat_rate: 25 },
      { name: 'Rabatt', quantity: 1, total: -40, total_tax: -10, vat_rate: 25 },
      { name: 'Presentkort', quantity: 1, total: 50, total_tax: 0, vat_rate: 0 },
    ])
  })

  it('sums in öre: amounts that drift in floating point add up to the öre', () => {
    // 3.35 + 3.35 + 3.37 is 10.069999999999999 in floating point, and 0.1 + 0.2 is 0.30000000000000004.
    const [row] = rowsOf(
      withLines(
        [
          { name: 'A', net: 3.35, tax: 0.1, vat_rate: 3 },
          { name: 'B', net: 3.35, tax: 0.1, vat_rate: 3 },
          { name: 'C', net: 3.37, tax: 0.1, vat_rate: 3 },
        ],
        10.37,
      ),
    )
    expect(row.vat_breakdown).toEqual([{ rate: 3, net: 10.07, tax: 0.3 }])
    expect(row.total_tax).toBe(0.3)
  })

  it('refuses an amount with more than two decimals instead of rounding its half öre either way', () => {
    expect(problemsOf(request({ orders: [order({ total: 1250.005 })] }))).toEqual([['order', 0, 'amount_precision', 'total']])
    expect(
      problemsOf(request({ orders: [order({ total: 1.26, vat_breakdown: [{ rate: 25, net: 1.005, tax: 0.25 }] })] })),
    ).toEqual([['order', 0, 'amount_precision', 'vat_breakdown[0].net']])
    expect(problemsOf(withLines([{ name: 'A', net: 1, tax: 0.255, vat_rate: 25 }], 1.26))).toEqual([
      ['order', 0, 'amount_precision', 'lines[0].tax'],
    ])
  })

  it('takes a half öre of VAT rounded either way', () => {
    // 0.58 at 25 % is 14.5 öre.
    for (const [tax, total] of [
      [0.14, 0.72],
      [0.15, 0.73],
    ]) {
      expect(problemsOf(request({ orders: [order({ total, vat_breakdown: [{ rate: 25, net: 0.58, tax }] })] }))).toEqual([])
    }
  })

  it('takes any country\'s rate with at most two decimals', () => {
    const rows = rowsOf(
      request({
        orders: [
          order({ taxed_country: 'FI', total: 1255, vat_breakdown: [{ rate: 25.5, net: 1000, tax: 255 }] }),
          order({ order_id: '1043', taxed_country: 'DE', total: 1190, vat_breakdown: [{ rate: 19, net: 1000, tax: 190 }] }),
        ],
      }),
    )
    expect(rows.map((row) => row.vat_breakdown[0].rate)).toEqual([25.5, 19])
    expect(problemsOf(request({ orders: [order({ vat_breakdown: [{ rate: 25.555, net: 1000, tax: 250 }] })] }))).toEqual([
      ['order', 0, 'rate_invalid', 'vat_breakdown[0].rate'],
    ])
    expect(problemsOf(request({ orders: [order({ vat_breakdown: [{ rate: -25, net: 1000, tax: 250 }] })] }))).toEqual([
      ['order', 0, 'rate_invalid', 'vat_breakdown[0].rate'],
    ])
  })

  it('refuses VAT without a rate: a rate is never worked out from the amounts', () => {
    expect(problemsOf(request({ orders: [order({ vat_breakdown: [{ rate: 0, net: 1000, tax: 250 }] })] }))).toEqual([
      ['order', 0, 'tax_without_rate', 'vat_breakdown[0].tax'],
    ])
    expect(problemsOf(withLines([{ name: 'Tröja', net: 1000, tax: 250, vat_rate: 0 }], 1250))).toEqual([
      ['order', 0, 'tax_without_rate', 'lines[0].tax'],
    ])
  })

  it('refuses VAT stated under another rate than its own', () => {
    // 12 % of VAT stated as 25 %.
    expect(
      problemsOf(request({ orders: [order({ total: 1120, vat_breakdown: [{ rate: 25, net: 1000, tax: 120 }] })] })),
    ).toEqual([['order', 0, 'tax_rate_mismatch', 'vat_breakdown[0].tax']])
    // Half a percentage point off: Finland's 25.5 % stated as 25 %.
    expect(
      problemsOf(request({ orders: [order({ total: 1255, vat_breakdown: [{ rate: 25, net: 1000, tax: 255 }] })] })),
    ).toEqual([['order', 0, 'tax_rate_mismatch', 'vat_breakdown[0].tax']])
    expect(problemsOf(withLines([{ name: 'Tröja', net: 1000, tax: 120, vat_rate: 25 }], 1120))).toEqual([
      ['order', 0, 'tax_rate_mismatch', 'lines[0].tax'],
    ])
  })

  it('takes the rounding a store\'s own sums carry', () => {
    // A bucket added up from many lines rounded one by one.
    expect(
      problemsOf(request({ orders: [order({ total: 1250.4, vat_breakdown: [{ rate: 25, net: 1000, tax: 250.4 }] })] })),
    ).toEqual([])
    // VAT rounded per unit: 100 pieces at 0.39 with 0.10 of VAT each.
    expect(problemsOf(withLines([{ name: 'Skruv', quantity: 100, net: 39, tax: 10, vat_rate: 25 }], 49))).toEqual([])
    // The same VAT on one piece is no rounding.
    expect(problemsOf(withLines([{ name: 'Skruv', quantity: 1, net: 39, tax: 10, vat_rate: 25 }], 49))).toEqual([
      ['order', 0, 'tax_rate_mismatch', 'lines[0].tax'],
    ])
    // Half an öre per piece at most: on 5000 pieces that is 25, so a VAT 25 above its rate still reads as rounding.
    expect(problemsOf(withLines([{ name: 'Bricka', quantity: 5000, net: 400, tax: 125, vat_rate: 25 }], 525))).toEqual([])
    // One öre on a stated bucket.
    expect(problemsOf(request({ orders: [order({ total: 1.26, vat_breakdown: [{ rate: 25, net: 1, tax: 0.26 }] })] }))).toEqual([])
    expect(problemsOf(request({ orders: [order({ total: 1.27, vat_breakdown: [{ rate: 25, net: 1, tax: 0.27 }] })] }))).toEqual([
      ['order', 0, 'tax_rate_mismatch', 'vat_breakdown[0].tax'],
    ])
  })

  it('refuses another rate\'s VAT on a line of many cheap pieces', () => {
    // 12 % of VAT stated as 25 % on 5000 pieces for 400 in all: 52 off, and 25.01 is the most rounding gives.
    expect(problemsOf(withLines([{ name: 'Bricka', quantity: 5000, net: 400, tax: 48, vat_rate: 25 }], 448))).toEqual([
      ['order', 0, 'tax_rate_mismatch', 'lines[0].tax'],
    ])
    // And on 100 pieces for 39 in all: 5.07 off against 0.51.
    expect(problemsOf(withLines([{ name: 'Skruv', quantity: 100, net: 39, tax: 4.68, vat_rate: 25 }], 43.68))).toEqual([
      ['order', 0, 'tax_rate_mismatch', 'lines[0].tax'],
    ])
  })

  it('counts pieces only for a whole quantity: 2.5 kg is one thing priced', () => {
    // The per-piece rounding that passes for 100 pieces does not pass for 99.5 of something weighed.
    expect(problemsOf(withLines([{ name: 'Skruv', quantity: 99.5, net: 39, tax: 10, vat_rate: 25 }], 49))).toEqual([
      ['order', 0, 'tax_rate_mismatch', 'lines[0].tax'],
    ])
    expect(problemsOf(withLines([{ name: 'Ost', quantity: 2.5, net: 100, tax: 12, vat_rate: 12 }], 112))).toEqual([])
    // Its quantity is kept as sent.
    expect(rowsOf(withLines([{ name: 'Ost', quantity: 2.5, net: 100, tax: 12, vat_rate: 12 }], 112))[0].line_items[0].quantity).toBe(2.5)
  })

  it('refuses a total its net and VAT do not add up to, beyond what booking takes as öresavrundning', () => {
    expect(problemsOf(request({ orders: [order({ total: 1299 })] }))).toEqual([['order', 0, 'sum_mismatch', 'total']])
    expect(problemsOf(request({ orders: [order({ total: 1251 })] }))).toEqual([])
    expect(problemsOf(request({ orders: [order({ total: 1251.01 })] }))).toEqual([['order', 0, 'sum_mismatch', 'total']])
  })

  it('holds a total in another currency to five hundredths: a whole unit of it is many kronor', () => {
    const euro = (total: number) => request({ orders: [order({ currency: 'EUR', total })] })
    expect(problemsOf(euro(1250.05))).toEqual([])
    expect(problemsOf(euro(1250.06))).toEqual([['order', 0, 'sum_mismatch', 'total']])
    expect(problemsOf(euro(1251))).toEqual([['order', 0, 'sum_mismatch', 'total']])
    // A refund is held to its order's currency.
    expect(problemsOf(request({ orders: [order({ currency: 'EUR' })], refunds: [refund({ total: 625.06 })] }))).toEqual([
      ['refund', 0, 'sum_mismatch', 'total'],
    ])
    expect(problemsOf(request({ refunds: [refund({ total: 626 })] }))).toEqual([])
    expect(problemsOf(request({ refunds: [refund({ total: 626.01 })] }))).toEqual([['refund', 0, 'sum_mismatch', 'total']])
  })

  it('wants the buckets or the lines, never both and never neither', () => {
    const lines = [{ name: 'Tröja', net: 1000, tax: 250, vat_rate: 25 }]
    expect(problemsOf(request({ orders: [order({ lines })] }))).toEqual([['order', 0, 'vat_ambiguous', undefined]])
    expect(problemsOf(request({ orders: [order({ vat_breakdown: undefined })] }))).toEqual([['order', 0, 'vat_missing', undefined]])
  })

  it('adds two buckets of one rate together', () => {
    const [row] = rowsOf(
      request({
        orders: [
          order({
            vat_breakdown: [
              { rate: 25, net: 600, tax: 150 },
              { rate: 25, net: 400, tax: 100 },
            ],
          }),
        ],
      }),
    )
    expect(row.vat_breakdown).toEqual([{ rate: 25, net: 1000, tax: 250 }])
  })
})

describe('a refund row', () => {
  it('is its order\'s negative row: total and VAT negative, the buckets as the amounts refunded', () => {
    const rows = rowsOf(request({ orders: [order({ taxed_country: 'DE', ships_nothing: true })], refunds: [refund()] }))
    expect(rows[1]).toMatchObject({
      platform: 'api',
      store_scope: 'exempelbutiken',
      row_type: 'refund',
      parent_external_id: 'api_exempelbutiken_order_1042',
      external_id: 'api_exempelbutiken_refund_r-7',
      platform_order_id: 'r-7',
      order_number: 'A-1042',
      status: 'refund',
      is_paid: true,
      order_date: '2026-12-03',
      paid_date: '2026-12-03',
      currency: 'SEK',
      total: -625,
      total_tax: -125,
      vat_breakdown: [{ rate: 25, net: 500, tax: 125 }],
      line_items: [],
      // Its order's country, goods-or-services reading and payment method.
      customer_country: 'DE',
      customer_country_taxed: true,
      ships_nothing: true,
      payment_method: 'card',
      refunded_total: 0,
    })
  })

  it('builds its buckets from lines like an order, and keeps no lines', () => {
    const rows = rowsOf(
      request({
        refunds: [
          refund({
            vat_breakdown: undefined,
            total: 674,
            lines: [
              { name: 'Tröja', net: 500, tax: 125, vat_rate: 25 },
              { name: 'Frakt', net: 39.2, tax: 9.8, vat_rate: 25 },
            ],
          }),
        ],
      }),
    )
    expect(rows[1]).toMatchObject({ total: -674, total_tax: -134.8, vat_breakdown: [{ rate: 25, net: 539.2, tax: 134.8 }], line_items: [] })
  })

  it('takes what it needs from an order sent before', () => {
    const stored = new Map<string, RefundParent>([
      [
        '900',
        {
          order_number: 'A-900',
          currency: 'eur',
          customer_country: 'FI',
          customer_country_taxed: true,
          ships_nothing: false,
          payment_method: 'invoice',
          payment_method_title: 'Faktura',
          customer_name: 'Anna Exempel',
          customer_company: null,
          customer_email: 'anna@example.com',
          customer_orgnr: null,
        },
      ],
    ])
    const rows = rowsOf(request({ orders: [], refunds: [refund({ order_id: '900' })] }), stored)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      parent_external_id: 'api_exempelbutiken_order_900',
      order_number: 'A-900',
      currency: 'EUR',
      customer_country: 'FI',
      customer_country_taxed: true,
      payment_method: 'invoice',
      payment_method_title: 'Faktura',
      customer_name: 'Anna Exempel',
      customer_email: 'anna@example.com',
    })
  })

  it('is refused when its order is neither in the request nor sent before', () => {
    expect(problemsOf(request({ refunds: [refund({ order_id: '900' })] }))).toEqual([
      ['refund', 0, 'refund_parent_unknown', 'order_id'],
    ])
    // The order number alone does not say which order: the currency is needed with it.
    expect(problemsOf(request({ refunds: [refund({ order_id: '900', order_number: 'A-900' })] }))).toEqual([
      ['refund', 0, 'refund_parent_unknown', 'order_id'],
    ])
  })

  it('is left for the import to ask about when it names the number and currency of an order that is not here', () => {
    const input = request({ refunds: [refund({ order_id: '900', order_number: '#A-900', currency: 'eur' })] })
    const checked = checkImport(input)
    const mapped = mapImport(input, checked, new Map())
    expect([...checked.problems, ...mapped.problems]).toEqual([])
    expect(mapped.orphans).toEqual([
      { index: 0, source_id: 'r-7', external_id: 'api_exempelbutiken_refund_r-7', order_number: '#A-900', currency: 'EUR' },
    ])
    expect(mapped.rows.map((mappedRow) => mappedRow.kind)).toEqual(['order'])
  })

  it('is refused when it states another currency than its order, or one that is no code', () => {
    expect(problemsOf(request({ refunds: [refund({ currency: 'EUR' })] }))).toEqual([
      ['refund', 0, 'currency_mismatch', 'currency'],
    ])
    expect(problemsOf(request({ refunds: [refund({ currency: 'kr' })] }))).toEqual([
      ['refund', 0, 'currency_invalid', 'currency'],
    ])
    expect(rowsOf(request({ refunds: [refund({ currency: 'sek', order_number: 'A-1042' })] }))[1]).toMatchObject({
      currency: 'SEK',
      order_number: 'A-1042',
    })
  })

  it('says nothing of its own when its order in the request is the one with the problem', () => {
    expect(problemsOf(request({ orders: [order({ total: 1299 })], refunds: [refund()] }))).toEqual([
      ['order', 0, 'sum_mismatch', 'total'],
    ])
  })

  it('is refused with no amount, a negative one, or a date without an offset', () => {
    expect(problemsOf(request({ refunds: [refund({ total: -625 })] }))).toContainEqual(['refund', 0, 'total_not_positive', 'total'])
    expect(problemsOf(request({ refunds: [refund({ refund_date: '2026-12-03T10:00:00' })] }))).toEqual([
      ['refund', 0, 'date_without_offset', 'refund_date'],
    ])
    expect(problemsOf(request({ refunds: [refund(), refund()] }))).toEqual([['refund', 1, 'duplicate_id', 'refund_id']])
  })
})
