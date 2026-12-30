import { describe, expect, it } from 'vitest'
import { orderBuyerVatNumber, orderEuGoodsDestination, orderInvoiceDeliveryCountry, orderVatNumberForCard } from '../invoice-buyer-vat'
import { EU_GOODS_SUPPLY_NOTICE, resolveInvoiceVatRules } from '@/lib/invoices/vat-rules'
import { getRevenueAccount } from '@/lib/bookkeeping/invoice-accounts'
import type { WebshopOrder } from '@/types'

type OrderFields = Pick<
  WebshopOrder,
  | 'platform'
  | 'customer_country'
  | 'customer_country_taxed'
  | 'customer_vat_number'
  | 'total_tax'
  | 'line_items'
  | 'vat_breakdown'
>

/** A WooCommerce order to a German business, which the store's VAT plugin sold without VAT. */
const wooOrder = (overrides: Partial<OrderFields> = {}): OrderFields => ({
  platform: 'woocommerce',
  customer_country: 'DE',
  customer_country_taxed: true,
  customer_vat_number: 'DE123456789',
  total_tax: 0,
  line_items: [{ name: 'Produkt A', quantity: 2, total: 500, total_tax: 0, vat_rate: 0 }],
  vat_breakdown: [{ rate: 0, net: 500, tax: 0 }],
  ...overrides,
})

/** The same order where the store charged Swedish VAT (its plugin did not accept the number). */
const swedishVat = {
  total_tax: 125,
  line_items: [{ name: 'Produkt A', quantity: 2, total: 500, total_tax: 125, vat_rate: 25 }],
  vat_breakdown: [{ rate: 25, net: 500, tax: 125 }],
}

describe('orderEuGoodsDestination', () => {
  it('is the taxed country of a WooCommerce row that carries it, Sweden included', () => {
    expect(orderEuGoodsDestination(wooOrder())).toBe('DE')
    expect(orderEuGoodsDestination(wooOrder({ customer_country: 'SE' }))).toBe('SE')
    expect(orderEuGoodsDestination(wooOrder({ customer_country: 'gr' }))).toBe('GR')
  })

  it('is null without a known EU destination', () => {
    expect(orderEuGoodsDestination(wooOrder({ customer_country: null }))).toBeNull()
    expect(orderEuGoodsDestination(wooOrder({ customer_country_taxed: false }))).toBeNull()
    expect(orderEuGoodsDestination(wooOrder({ customer_country: 'NO' }))).toBeNull()
    expect(orderEuGoodsDestination(wooOrder({ customer_country: 'US' }))).toBeNull()
  })
})

describe('orderBuyerVatNumber', () => {
  it("offers the number for an EU business whose billing country its prefix names", () => {
    expect(orderBuyerVatNumber(wooOrder(), 'eu_business', 'DE')).toBe('DE123456789')
    expect(orderBuyerVatNumber(wooOrder({ customer_vat_number: 'EL123456789', customer_country: 'GR' }), 'eu_business', 'GR')).toBe('EL123456789')
    // Billed in Germany, shipped to Sweden with Swedish VAT: the number is the buyer's all the same.
    expect(orderBuyerVatNumber(wooOrder({ ...swedishVat, customer_country: 'SE' }), 'eu_business', 'DE')).toBe('DE123456789')
  })

  it('offers nothing to anyone else, or without an EU destination', () => {
    expect(orderBuyerVatNumber(wooOrder({ customer_vat_number: null }), 'eu_business', 'DE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder(), 'eu_business', 'DK')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder(), 'individual', 'DE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder(), 'swedish_business', 'SE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder({ customer_country: null }), 'eu_business', 'DE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder({ customer_country: 'NO' }), 'eu_business', 'DE')).toBeNull()
  })

  it("offers nothing when the store's charge does not fit the destination", () => {
    // Swedish VAT on goods sent abroad, or on a line of them.
    expect(orderBuyerVatNumber(wooOrder(swedishVat), 'eu_business', 'DE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder({ ...swedishVat, total_tax: 0 }), 'eu_business', 'DE')).toBeNull()
    // No VAT on goods kept in Sweden.
    expect(orderBuyerVatNumber(wooOrder({ customer_country: 'SE' }), 'eu_business', 'DE')).toBeNull()
  })
})

describe('orderVatNumberForCard', () => {
  const order = (overrides: Partial<OrderFields> = {}) => ({
    ...wooOrder(overrides), customer_company: 'Beispiel GmbH' as string | null, customer_address_country: 'DE' as string | null,
  })

  it("is the checkout's number for a company in the number's country, by the card or by the order", () => {
    expect(orderVatNumberForCard(order())).toBe('DE123456789')
    expect(orderVatNumberForCard(order(), 'DE')).toBe('DE123456789')
    expect(orderVatNumberForCard(order(), 'AT')).toBeNull()
    expect(orderVatNumberForCard({ ...order(), customer_address_country: 'AT' })).toBeNull()
  })

  it('is null without a company on the order, for goods that stay in Sweden, when nothing ships, and where the store charged Swedish VAT', () => {
    expect(orderVatNumberForCard({ ...order(), customer_company: ' ' })).toBeNull()
    expect(orderVatNumberForCard(order({ ...swedishVat, customer_country: 'SE' }))).toBeNull()
    expect(orderVatNumberForCard({ ...order(), ships_nothing: true })).toBeNull()
    expect(orderVatNumberForCard(order(swedishVat))).toBeNull()
    expect(orderVatNumberForCard(order({ customer_vat_number: null }))).toBeNull()
  })
})

describe('orderInvoiceDeliveryCountry', () => {
  const card = {
    customer_type: 'eu_business' as const,
    vat_number: 'DE123456789',
    vat_number_validated: true,
  }

  it("states the destination for an EU business whose confirmed number is the order's, spaced or in lower case", () => {
    expect(orderInvoiceDeliveryCountry(wooOrder(), card)).toBe('DE')
    expect(orderInvoiceDeliveryCountry(wooOrder(), { ...card, vat_number: 'de 123 456 789' })).toBe('DE')
    const greekOrder = wooOrder({ customer_country: 'GR', customer_vat_number: 'EL123456789' })
    expect(orderInvoiceDeliveryCountry(greekOrder, { ...card, vat_number: 'EL123456789' })).toBe('GR')
  })

  it('states nothing for a card whose prefix the invoice rules would refuse as it is written', () => {
    const greekOrder = wooOrder({ customer_country: 'GR', customer_vat_number: 'EL123456789' })
    expect(orderInvoiceDeliveryCountry(greekOrder, { ...card, vat_number: 'GR123456789' })).toBeNull()
    const swedishNumber = wooOrder({ customer_vat_number: 'SE556677889901' })
    expect(orderInvoiceDeliveryCountry(swedishNumber, { ...card, vat_number: 'SE556677889901' })).toBeNull()
  })

  it("states Sweden for goods kept here with Swedish VAT, and nothing when the store's charge does not fit", () => {
    expect(orderInvoiceDeliveryCountry(wooOrder({ ...swedishVat, customer_country: 'SE' }), card)).toBe('SE')
    expect(orderInvoiceDeliveryCountry(wooOrder({ customer_country: 'SE' }), card)).toBeNull()
    expect(orderInvoiceDeliveryCountry(wooOrder(swedishVat), card)).toBeNull()
  })

  it('states nothing for any other customer or order', () => {
    expect(orderInvoiceDeliveryCountry(wooOrder(), { ...card, vat_number_validated: false })).toBeNull()
    expect(orderInvoiceDeliveryCountry(wooOrder(), { ...card, vat_number: null })).toBeNull()
    expect(orderInvoiceDeliveryCountry(wooOrder(), { ...card, vat_number: 'DE999999999' })).toBeNull()
    expect(orderInvoiceDeliveryCountry(wooOrder(), { ...card, customer_type: 'swedish_business' })).toBeNull()
    expect(orderInvoiceDeliveryCountry(wooOrder({ customer_vat_number: null }), card)).toBeNull()
    expect(orderInvoiceDeliveryCountry(wooOrder({ customer_country: null }), card)).toBeNull()
    expect(orderInvoiceDeliveryCountry(wooOrder({ customer_country: 'NO' }), card)).toBeNull()
  })
})

/**
 * What the draft becomes, through the real invoice rules: the customer the
 * route creates (an EU business with the VIES-confirmed number) and the
 * delivery country it states.
 */
describe('the draft for a VIES-confirmed EU business, with the real invoice rules', () => {
  const customer = {
    customer_type: 'eu_business' as const,
    country: 'DE',
    vat_number: 'DE123456789',
    vat_number_validated: true,
  }

  it('is an unionsintern varuleverans when the goods go to another member state (ruta 35, 3108)', () => {
    const resolved = resolveInvoiceVatRules(customer, {
      vat_treatment: null,
      delivery_country: orderInvoiceDeliveryCountry(wooOrder(), customer),
      vat_registration_id: null,
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.rules).toMatchObject({ treatment: 'reverse_charge', rate: 0, momsRuta: '35' })
    expect(resolved.rules.reverseChargeText).toBe(EU_GOODS_SUPPLY_NOTICE)
    expect(getRevenueAccount(resolved.rules.treatment, 'aktiebolag', { goods: true })).toBe('3108')
  })

  it('carries Swedish VAT when the goods stay in Sweden (ruta 05)', () => {
    const resolved = resolveInvoiceVatRules(customer, {
      vat_treatment: null,
      delivery_country: orderInvoiceDeliveryCountry(wooOrder({ ...swedishVat, customer_country: 'SE' }), customer),
      vat_registration_id: null,
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.rules).toMatchObject({ treatment: 'standard_25', rate: 25, momsRuta: '05' })
  })

  it('would be a sale of services without the stated destination (ruta 39), which orderInvoiceDeliveryCountry avoids', () => {
    const resolved = resolveInvoiceVatRules(customer, null)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.rules).toMatchObject({ treatment: 'reverse_charge', momsRuta: '39' })
  })

  // An order sent over the API can say that nothing on it ships and carry the
  // buyer's VAT number: a service to a business in another EU country.
  it('is a sale of services when nothing on the order ships: no goods leave Sweden (ruta 39, 3308)', () => {
    const serviceOrder = { ...wooOrder({ platform: 'api' }), ships_nothing: true }
    // The buyer's number still goes on the card: the invoice names it.
    expect(orderBuyerVatNumber(serviceOrder, 'eu_business', 'DE')).toBe('DE123456789')
    expect(orderInvoiceDeliveryCountry(serviceOrder, customer)).toBeNull()

    const resolved = resolveInvoiceVatRules(customer, {
      vat_treatment: null,
      delivery_country: orderInvoiceDeliveryCountry(serviceOrder, customer),
      vat_registration_id: null,
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.rules).toMatchObject({ treatment: 'reverse_charge', rate: 0, momsRuta: '39' })
    expect(getRevenueAccount(resolved.rules.treatment, 'aktiebolag', { goods: false })).toBe('3308')
  })

  it('still states the destination for the same order when its goods ship', () => {
    const goodsOrder = { ...wooOrder({ platform: 'api' }), ships_nothing: false }
    expect(orderInvoiceDeliveryCountry(goodsOrder, customer)).toBe('DE')
    // That every line ships is for the OSS underlag: it changes no invoice.
    const everyLineShips = { ...goodsOrder, ships_everything: true }
    expect(orderInvoiceDeliveryCountry(everyLineShips, customer)).toBe('DE')
  })
})
