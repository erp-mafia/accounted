import { describe, expect, it } from 'vitest'
import { roundOre, sumOre } from '@/lib/money'
import { buildOrderBookingLines } from '@/lib/webshop-orders/booking-lines'
import { isVoidable } from '@/lib/webshop-orders/booking-status'
import { carriesTaxedCountry } from '@/lib/webshop-orders/country-routing'
import type { WebshopOrderUpsert } from '@/lib/webshop-orders/types'
import { mapOrder, nyehandelOrderExternalId, nyehandelRefundExternalId, swedishDay } from '../lib/order-map'
import { hasLateEvent, orderPayment } from '../lib/payment-state'
import type { NyehandelOrder } from '../types'
import {
  IDENTIFIER,
  makeConnection,
  makeFourDecimalOrder,
  makeFourDecimalReturn,
  makeItem,
  makeOrder,
  makePayment,
  makeReturn,
  METHODS,
  sek,
} from './fixtures'

/** A case of a table: what it is called, and how the order differs. */
type Case = [string, Partial<NyehandelOrder>]

const map = (order: NyehandelOrder) => mapOrder(makeConnection(), order, METHODS)

function orderRow(order: NyehandelOrder): WebshopOrderUpsert {
  const { rows } = map(order)
  expect(rows[0]?.row_type).toBe('order')
  return rows[0]
}

/** The invariant of every stored split: the buckets are the row's own figures. */
function expectReconciled(row: WebshopOrderUpsert) {
  const tax = sumOre(row.vat_breakdown.map((bucket) => bucket.tax))
  const net = sumOre(row.vat_breakdown.map((bucket) => bucket.net))
  expect(tax).toBe(Math.abs(row.total_tax))
  expect(roundOre(net + tax)).toBe(Math.abs(row.total))
}

describe('external ids', () => {
  it('are frozen: changing a template orphans every stored row', () => {
    expect(nyehandelOrderExternalId('acme-outlet', 1001)).toBe('nyehandel_acme-outlet_order_1001')
    expect(nyehandelRefundExternalId('acme-outlet', 801)).toBe('nyehandel_acme-outlet_refund_801')
    const { rows } = map(makeOrder({ returns: [makeReturn()] }))
    expect(rows.map((row) => row.external_id)).toEqual([
      `nyehandel_${IDENTIFIER}_order_1001`,
      `nyehandel_${IDENTIFIER}_refund_801`,
    ])
  })
})

describe('mapOrder: a paid order', () => {
  it('carries what booking and invoicing need', () => {
    const { rows, problems } = map(makeOrder())
    expect(problems).toEqual([])
    expect(rows).toEqual([
      {
        platform: 'nyehandel',
        store_scope: IDENTIFIER,
        store_label: 'Nyehandel 00000000',
        connection_id: 'conn-1',
        row_type: 'order',
        parent_external_id: null,
        external_id: `nyehandel_${IDENTIFIER}_order_1001`,
        platform_order_id: '1001',
        order_number: '#000123',
        status: 'deliverable',
        is_paid: true,
        order_date: '2026-12-02',
        paid_date: '2026-12-02',
        currency: 'SEK',
        total: 125,
        total_tax: 25,
        vat_breakdown: [{ rate: 25, net: 100, tax: 25 }],
        line_items: [{ name: 'Exempelvara', quantity: 1, total: 100, total_tax: 25, vat_rate: 25 }],
        customer_name: 'Test Testsson',
        customer_company: null,
        customer_email: 'kund@example.test',
        customer_orgnr: null,
        customer_country: 'SE',
        customer_country_taxed: true,
        ships_nothing: false,
        ships_everything: true,
        customer_address_country: 'SE',
        customer_address_line1: 'Exempelgatan 1',
        customer_address_line2: null,
        customer_postal_code: '111 11',
        customer_city: 'Exempelstad',
        customer_vat_number: null,
        payment_method: 'kustom',
        payment_method_title: 'Kustom Checkout',
        gateway_reference: 'ref-1',
        refunded_total: 0,
      },
    ])
  })

  it('never lets a field the feed does not read into a row', () => {
    const sent = {
      ...makeOrder(),
      customer: { ...makeOrder().customer, ssn: 'SSN-PLACEHOLDER', phone: 'PHONE-PLACEHOLDER' },
      checkout_message: 'MESSAGE-PLACEHOLDER',
    } as NyehandelOrder
    expect(JSON.stringify(map(sent))).not.toContain('PLACEHOLDER')
  })
})

describe('VAT per rate', () => {
  it('splits the four-decimal answer of a real store into whole öre that add up to what was paid', () => {
    const row = orderRow(makeFourDecimalOrder({ payment_method_id: 6 }))
    expect(row).toMatchObject({ total: 503.42, total_tax: 68.22, is_paid: true, paid_date: '2026-12-16' })
    expect(row.vat_breakdown).toEqual([
      { rate: 25, net: 221.6, tax: 55.4 },
      { rate: 6, net: 213.6, tax: 12.82 },
    ])
    expectReconciled(row)
    expect(row.line_items).toEqual([
      { name: 'Exempelmugg', quantity: 1, total: 159.2, total_tax: 39.8, vat_rate: 25 },
      { name: 'Exempelbok', quantity: 3, total: 213.6, total_tax: 12.82, vat_rate: 6 },
      { name: 'Frakt', quantity: 1, total: 39.2, total_tax: 9.8, vat_rate: 25 },
      { name: 'Betalningsavgift', quantity: 1, total: 23.2, total_tax: 5.8, vat_rate: 25 },
    ])
    expect(row).toMatchObject({ payment_method: 'offline', payment_method_title: 'Testbetalning' })
  })

  it('books that order in balance, without an öresavrundning', () => {
    const lines = buildOrderBookingLines({
      order: { ...orderRow(makeFourDecimalOrder()), total_sek: 503.42, exchange_rate: 1 },
    })
    expect(sumOre(lines.map((line) => line.debit_amount))).toBe(503.42)
    expect(sumOre(lines.map((line) => line.credit_amount))).toBe(503.42)
    expect(lines.map((line) => line.account_number)).toEqual(['1686', '3001', '2611', '3003', '2631'])
  })

  it('takes a discount off the rate it was given at', () => {
    const row = orderRow(
      makeOrder({
        items: [
          makeItem({ total: sek(200) }),
          makeItem({ id: 12, vat_rate: 12, total: sek(100) }),
          makeItem({ id: 13, type: 'discount', name: null, total: sek(-40) }),
        ],
        vat: sek(52),
        total_incl_vat: sek(312),
      }),
    )
    expect(row.vat_breakdown).toEqual([
      { rate: 25, net: 160, tax: 40 },
      { rate: 12, net: 100, tax: 12 },
    ])
    expect(row.line_items[2]).toMatchObject({ name: 'Rabatt', total: -40, total_tax: -10 })
    // A discount does not ship: the order is still goods only.
    expect(row.ships_everything).toBe(true)
    expectReconciled(row)
  })

  it('puts shipping split over a mixed cart on each of its rates', () => {
    const row = orderRow(
      makeOrder({
        items: [makeItem({ total: sek(100) }), makeItem({ id: 12, vat_rate: 6, total: sek(100) })],
        shipping_by_vat_rate: [
          { vat_rate: 25, price: sek(20), vat: sek(5) },
          { vat_rate: 6, price: sek(20), vat: sek(1.2) },
        ],
        vat: sek(37.2),
        total_incl_vat: sek(277.2),
      }),
    )
    expect(row.vat_breakdown).toEqual([
      { rate: 25, net: 120, tax: 30 },
      { rate: 6, net: 120, tax: 7.2 },
    ])
    expectReconciled(row)
  })

  it('gives an öre that rounding leaves over to the largest taxed bucket, every time', () => {
    // 33,333 + 33,333 + 33,333 at three rates: each bucket rounds on its own.
    const order = makeOrder({
      items: [25, 12, 6].map((rate, i) => makeItem({ id: 20 + i, vat_rate: rate, total: sek(33.333) })),
      vat: sek(14.3332),
      total_incl_vat: sek(114.3322),
    })
    const row = orderRow(order)
    expectReconciled(row)
    expect(row.vat_breakdown).toEqual([
      { rate: 25, net: 33.34, tax: 8.33 },
      { rate: 12, net: 33.33, tax: 4 },
      { rate: 6, net: 33.33, tax: 2 },
    ])
    expect(orderRow(order).vat_breakdown).toEqual(row.vat_breakdown)
  })

  it('puts what rounding the lines leaves over on the largest line, so an invoice from the order bills its total', () => {
    const row = orderRow(
      makeOrder({
        items: [25, 12, 6].map((rate, i) => makeItem({ id: 20 + i, vat_rate: rate, total: sek(33.333) })),
        vat: sek(14.3332),
        total_incl_vat: sek(114.3322),
      }),
    )
    const sum = (key: 'total' | 'total_tax') => Math.round(row.line_items.reduce((acc, line) => acc + line[key] * 100, 0))
    expect(sum('total') + sum('total_tax')).toBe(Math.round(row.total * 100))
    expect(sum('total_tax')).toBe(Math.round(row.total_tax * 100))
  })

  it('keeps a momsfri order in one 0 % bucket', () => {
    const row = orderRow(
      makeOrder({ items: [makeItem({ vat_rate: 0, total: sek(80) })], vat: sek(0), total_incl_vat: sek(80) }),
    )
    expect(row.vat_breakdown).toEqual([{ rate: 0, net: 80, tax: 0 }])
  })

  it('reads a package by its own total, not by its parts', () => {
    const item = { ...makeItem({ type: 'package', total: sek(100) }), package_items: [{ id: 1, total: sek(60) }, { id: 2, total: sek(40) }] }
    const row = orderRow(makeOrder({ items: [item] }))
    expect(row.vat_breakdown).toEqual([{ rate: 25, net: 100, tax: 25 }])
    expect(row).toMatchObject({ ships_everything: false, ships_nothing: false })
  })

  it.each<Case>([
    ['a line is missing from the sum', { total_incl_vat: sek(150), vat: sek(30) }],
    ['the total is one krona off', { total_incl_vat: sek(126) }],
    ['the total is two öre off', { total_incl_vat: sek(125.02) }],
    ['the VAT belongs to another rate', { total_incl_vat: sek(125), vat: sek(13.39) }],
    ['there are no lines', { items: [] }],
    ['a line is stated in another currency', { items: [makeItem({ total: { amount: 100, currency_iso: 'EUR' } })] }],
    ['VAT is stated on a part at 0 %', { items: [makeItem({ vat_rate: 25, total: sek(100) })], shipping_by_vat_rate: [{ vat_rate: 0, price: sek(10), vat: sek(2.5) }], vat: sek(27.5), total_incl_vat: sek(137.5) }],
    ['a rate is not a number', { items: [makeItem({ vat_rate: null as unknown as number })] }],
  ])('stores the order without a split when %s', (_what, overrides) => {
    const { rows, problems } = map(makeOrder(overrides))
    expect(problems).toEqual([{ code: 'order_vat_unclear', stored: true }])
    // The amounts are the store's own; only the split is left to a person, and
    // lines that do not make up the order never reach an invoice.
    expect(rows[0]).toMatchObject({ vat_breakdown: [], line_items: [], is_paid: true })
    expect(rows[0].total).toBe(roundOre((overrides.total_incl_vat ?? sek(125)).amount))
  })
})

describe('what cannot be read is left out, never guessed', () => {
  it.each([
    ['total', { total_incl_vat: undefined }],
    ['total that is text', { total_incl_vat: { amount: '125', currency_iso: 'SEK' } }],
    ['negative total', { total_incl_vat: sek(-125) }],
    ['VAT', { vat: null }],
    ['currency', { currency_iso: 'kr' }],
    ['date', { created_at: null, approved_at: null }],
  ])('an order without a readable %s', (_what, overrides) => {
    const { rows, problems } = map({ ...makeOrder(), ...overrides } as unknown as NyehandelOrder)
    expect(rows).toEqual([])
    expect(problems).toEqual([{ code: 'order_unreadable', stored: false }])
  })

  it('an order for nothing is not a problem, and holds nothing to book', () => {
    expect(map(makeOrder({ items: [], vat: sek(0), total_incl_vat: sek(0) }))).toEqual({ rows: [], problems: [] })
  })
})

describe('paid or not', () => {
  it('needs a completed payment, whatever the case it is written in', () => {
    expect(orderPayment(makeOrder())).toMatchObject({ paid: true, paidAt: '2026-12-02T10:15:00+01:00' })
    expect(orderPayment(makeOrder({ payment_transactions: [makePayment({ status: 'completed' })] })).paid).toBe(true)
  })

  it.each<Case>([
    ['nothing linked', { payment_transactions: [] }],
    // Seen on a real store: not approved, and approved without a payment.
    ['an order nobody has approved', { status: 'open', approved_at: null, payment_transactions: [] }],
    ['an approved order without a payment', { status: 'approved', payment_transactions: [] }],
    ['a payment still pending', { payment_transactions: [makePayment({ status: 'PENDING' })] }],
    ['a payment without a status', { payment_transactions: [makePayment({ status: null })] }],
    ['only a refund', { payment_transactions: [makePayment({ type: 'refund' })] }],
    ['only a gift card', { payment_transactions: [makePayment({ type: 'giftcard' })] }],
    ['a payment of part of the order', { payment_transactions: [makePayment({ amount: sek(50) })] }],
    ['an open order', { status: 'open' }],
    ['an order awaiting payment', { status: 'awaiting-payment' }],
  ])('is unpaid with %s, and still imported', (_what, overrides) => {
    const row = orderRow(makeOrder(overrides))
    expect(row).toMatchObject({ is_paid: false, paid_date: null, total: 125 })
  })

  it('a canceled order is cancelled and unpaid, as the Orders page reads it', () => {
    const canceled = orderRow(makeOrder({ status: 'canceled', payment_transactions: [] }))
    expect(canceled).toMatchObject({ status: 'cancelled', is_paid: false, paid_date: null })
    expect(isVoidable({ ...canceled, journal_entry_id: null, invoice_id: null, manually_booked_at: null })).toBe(true)
    expect(orderRow(makeOrder({ status: 'canceled' }))).toMatchObject({ status: 'cancelled', is_paid: false, refunded_total: 0 })
  })

  it('a canceled order that paid money back keeps its payment, so both can be booked', () => {
    const { rows } = map(makeOrder({ status: 'canceled', returns: [makeReturn()] }))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ status: 'cancelled', is_paid: true, refunded_total: 125 })
  })

  it('takes the day of the first completed payment', () => {
    const payments = [
      makePayment({ id: 2, created_at: '2026-12-05T08:00:00+01:00' }),
      makePayment({ id: 1, created_at: '2026-12-04T08:00:00+01:00' }),
      makePayment({ id: 3, status: 'FAILED', created_at: '2026-12-01T08:00:00+01:00' }),
    ]
    expect(orderRow(makeOrder({ payment_transactions: payments })).paid_date).toBe('2026-12-04')
  })
})

describe('hasLateEvent', () => {
  const CONNECTED = Date.parse('2026-12-01T00:00:00Z')

  it('finds the refund that left updated_at where it was', () => {
    const order = makeFourDecimalOrder({ updated_at: '2026-12-16T16:13:02+01:00' })
    expect(hasLateEvent(order, CONNECTED)).toBe(false)
    expect(hasLateEvent({ ...order, returns: [makeFourDecimalReturn()] }, CONNECTED)).toBe(true)
  })

  it('finds a payment that came in after the order last changed', () => {
    const order = makeOrder({ updated_at: '2026-12-02T10:00:00+01:00' })
    expect(hasLateEvent(order, CONNECTED)).toBe(true)
    expect(hasLateEvent({ ...order, payment_transactions: [] }, CONNECTED)).toBe(false)
  })

  it('leaves out money that moved before the store was connected', () => {
    const order = makeOrder({ updated_at: '2026-12-02T10:00:00+01:00', returns: [makeReturn()] })
    expect(hasLateEvent(order, Date.parse('2026-12-11T00:00:00Z'))).toBe(false)
  })

  it('does not take a return without a refund for one', () => {
    const asked = makeReturn({ refund_id: null, refunded_at: null })
    expect(hasLateEvent(makeOrder({ returns: [asked] }), CONNECTED)).toBe(false)
  })
})

describe('swedishDay', () => {
  it('reads the day in Stockholm, summer and winter', () => {
    expect(swedishDay('2026-10-31T23:30:00Z')).toBe('2026-11-01')
    expect(swedishDay('2026-07-31T22:30:00+00:00')).toBe('2026-08-01')
    expect(swedishDay('2026-12-16T16:12:05+01:00')).toBe('2026-12-16')
  })
  it('takes a time without an offset as the store’s own', () => {
    expect(swedishDay('2026-12-31 23:59:00')).toBe('2026-12-31')
  })
  it('answers null for anything else', () => {
    for (const value of [null, undefined, '', 'igår', '2026-99-99T00:00:00Z']) expect(swedishDay(value)).toBeNull()
  })
})

describe('foreign currency', () => {
  it('keeps the order in its own currency and leaves the rate to the ingest', () => {
    const eur = (amount: number) => ({ amount, currency_iso: 'EUR' })
    const row = orderRow(
      makeOrder({
        currency_iso: 'eur',
        shipping_address: { country: 'de' },
        items: [makeItem({ vat_rate: 19, total: eur(50) })],
        vat: eur(9.5),
        total_incl_vat: eur(59.5),
      }),
    )
    expect(row).toMatchObject({ currency: 'EUR', total: 59.5, total_tax: 9.5, customer_country: 'DE' })
    expect(row.vat_breakdown).toEqual([{ rate: 19, net: 50, tax: 9.5 }])
  })
})

describe('the taxed country', () => {
  const abroad = { billing_address: { country: 'NO' }, shipping_address: { country: 'DK' } }

  it('is where goods go, and the country rules may key on it', () => {
    const row = orderRow(makeOrder(abroad))
    expect(row.customer_country).toBe('DK')
    expect(row.customer_address_country).toBe('NO')
    expect(carriesTaxedCountry(row)).toBe(true)
  })

  it('is the billing country when nothing ships: the delivery address is a copy', () => {
    const row = orderRow(makeOrder({ ...abroad, items: [makeItem({ type: 'digital' })] }))
    expect(row).toMatchObject({ customer_country: 'NO', ships_nothing: true, ships_everything: false })
  })

  it('is unknown, not guessed, for goods without a delivery country and for a sale in the store', () => {
    expect(orderRow(makeOrder({ ...abroad, shipping_address: { country: null } })).customer_country).toBeNull()
    expect(orderRow(makeOrder({ ...abroad, type: 'cash_register' })).customer_country).toBeNull()
  })
})

describe('the buyer', () => {
  const company = (organization_number: string, vat_number: string | null = null) =>
    orderRow(
      makeOrder({
        customer: { email: null, organization_number },
        billing_address: { company_name: 'Exempel AB', country: 'SE', co_address: 'c/o Test', address2: 'Plan 2', vat_number },
      }),
    )

  it("keeps a company's number and VAT number", () => {
    expect(company('5560000001', 'SE556000000101')).toMatchObject({
      customer_company: 'Exempel AB',
      customer_orgnr: '556000-0001',
      customer_vat_number: 'SE556000000101',
      customer_address_line2: 'c/o Test, Plan 2',
      customer_name: null,
    })
  })

  it("never stores a sole trader's, which is a personal identity number", () => {
    // 1900-01-01 with a serial nobody has: the shape of a person's number.
    expect(company('000101-0000', 'SE000101000001')).toMatchObject({ customer_orgnr: null, customer_vat_number: null })
  })
})

describe('gift cards', () => {
  const part = makeOrder({ giftcard_payments_incl_vat: sek(50), returns: [makeReturn()] })

  it('holds an order paid in part with one for booking by hand', () => {
    const { rows } = map(part)
    expect(rows[0]).toMatchObject({
      status: 'needs_review',
      is_paid: false,
      payment_method: null,
      payment_method_title: 'Delad betalning: bokför manuellt',
      total: 125,
    })
    // Its refund is a row too, with no method the day booking could pick.
    expect(rows[1]).toMatchObject({ row_type: 'refund', total: -125, payment_method: null })
  })

  it('holds an order paid in full with one, which has no other payment', () => {
    const row = orderRow(
      makeOrder({ giftcard_payments_incl_vat: sek(125), payment_transactions: [makePayment({ type: 'giftcard' })] }),
    )
    expect(row).toMatchObject({
      status: 'needs_review',
      is_paid: false,
      payment_method_title: 'Betalt med presentkort/tillgodohavande: bokför manuellt',
    })
  })

  it('says unpaid, not held, while the rest has not been paid', () => {
    const row = orderRow(makeOrder({ giftcard_payments_incl_vat: sek(50), payment_transactions: [] }))
    expect(row).toMatchObject({ status: 'deliverable', is_paid: false, payment_method: 'kustom' })
  })
})

describe('payment methods', () => {
  it('leaves the method empty when the store has deleted it', () => {
    expect(orderRow(makeOrder({ payment_method_id: 99 }))).toMatchObject({ payment_method: null, payment_method_title: null })
    expect(orderRow(makeOrder({ payment_method_id: null }))).toMatchObject({ payment_method: null })
  })
})

describe('refunds', () => {
  it('is one negative row under its order, dated the day it was refunded', () => {
    const { rows, problems } = map(makeOrder({ returns: [makeReturn()] }))
    expect(problems).toEqual([])
    expect(rows[0].refunded_total).toBe(125)
    expect(rows[1]).toMatchObject({
      row_type: 'refund',
      parent_external_id: rows[0].external_id,
      platform_order_id: '801',
      order_number: '#000123',
      status: 'refund',
      is_paid: true,
      order_date: '2026-12-10',
      paid_date: '2026-12-10',
      total: -125,
      total_tax: -25,
      vat_breakdown: [{ rate: 25, net: 100, tax: 25 }],
      line_items: [],
      customer_country: 'SE',
      payment_method: 'kustom',
      gateway_reference: null,
    })
  })

  it('takes each part back at the rate it was sold at, after the return cost and no more', () => {
    const { rows, problems } = map(makeFourDecimalOrder({ status: 'shipped', returns: [makeFourDecimalReturn()] }))
    expect(problems).toEqual([])
    expect(rows[0]).toMatchObject({ status: 'shipped', is_paid: true, refunded_total: 359.94 })
    expect(rows[1]).toMatchObject({
      external_id: `nyehandel_${IDENTIFIER}_refund_1`,
      total: -359.94,
      total_tax: -50.34,
      order_date: '2026-12-16',
      // Magnitudes, as on every platform's refund rows: the row type carries
      // the direction and the booking reverses the sides.
      vat_breakdown: [
        { rate: 25, net: 167.2, tax: 41.8 },
        { rate: 6, net: 142.4, tax: 8.54 },
      ],
    })
    expectReconciled(rows[1])
  })

  it('books that refund in balance, as the reverse of a sale', () => {
    const { rows } = map(makeFourDecimalOrder({ returns: [makeFourDecimalReturn()] }))
    const lines = buildOrderBookingLines({ order: { ...rows[1], total_sek: -359.94, exchange_rate: 1 } })
    expect(lines.map((line) => [line.account_number, line.debit_amount, line.credit_amount])).toEqual([
      ['1686', 0, 359.94],
      ['3001', 167.2, 0],
      ['2611', 41.8, 0],
      ['3003', 142.4, 0],
      ['2631', 8.54, 0],
    ])
  })

  it('splits refunded shipping over the rates it was charged at', () => {
    const order = makeOrder({
      items: [makeItem({ total: sek(100) }), makeItem({ id: 12, vat_rate: 6, total: sek(100) })],
      shipping_by_vat_rate: [
        { vat_rate: 25, price: sek(40), vat: sek(10) },
        { vat_rate: 6, price: sek(47.1698), vat: sek(2.8302) },
      ],
      vat: sek(43.8302),
      total_incl_vat: sek(331),
      returns: [makeReturn({ total_refund_incl_vat: sek(100), refund_items: [], shipping_refund_incl_vat: sek(100) })],
    })
    const { rows, problems } = map(order)
    expect(problems).toEqual([])
    expect(rows[1].vat_breakdown).toEqual([
      { rate: 25, net: 40, tax: 10 },
      { rate: 6, net: 47.17, tax: 2.83 },
    ])
  })

  it('follows the one rate of the order when the refund does not name its lines', () => {
    const { rows, problems } = map(
      makeOrder({ returns: [makeReturn({ total_refund_incl_vat: sek(50), refund_items: null })] }),
    )
    expect(problems).toEqual([])
    expect(rows[1].vat_breakdown).toEqual([{ rate: 25, net: 40, tax: 10 }])
  })

  it('leaves the split to a person when the lines are unknown and the order has several rates', () => {
    const refund = makeReturn({
      total_refund_incl_vat: sek(100),
      refund_items: [{ order_item_id: 999, refunded_incl_vat: sek(100) }],
    })
    const { rows, problems } = map(makeFourDecimalOrder({ returns: [refund] }))
    expect(problems).toEqual([{ code: 'refund_vat_unclear', stored: true, refundId: 801 }])
    // Its share of the order's VAT stays on the row: a refund that says no VAT
    // would be prefilled as momsfri.
    expect(rows[1]).toMatchObject({ vat_breakdown: [], total: -100, total_tax: -13.55 })
  })

  it('is nothing until it is recorded, and nothing when the return cost took all of it', () => {
    const asked = makeReturn({ refund_id: null, total_refund_incl_vat: null, refund_items: null, refunded_at: null })
    expect(map(makeOrder({ returns: [asked] })).rows).toHaveLength(1)
    const swallowed = makeReturn({ total_refund_incl_vat: sek(0), refund_items: [] })
    expect(map(makeOrder({ returns: [swallowed] }))).toMatchObject({ problems: [] })
    expect(map(makeOrder({ returns: [swallowed] })).rows).toHaveLength(1)
  })

  it('is left out, and counted, when it cannot be read', () => {
    const { rows, problems } = map(
      makeOrder({ returns: [makeReturn({ total_refund_incl_vat: { amount: 10, currency_iso: 'EUR' } })] }),
    )
    expect(rows).toHaveLength(1)
    expect(problems).toEqual([{ code: 'refund_unreadable', stored: false, refundId: 801 }])
  })

  it('waits for the payment of an order nobody has paid', () => {
    const { rows } = map(makeOrder({ payment_transactions: [], returns: [makeReturn()] }))
    expect(rows.map((row) => row.row_type)).toEqual(['order'])
  })
})
