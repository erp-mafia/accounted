import { describe, expect, it } from 'vitest'
import { orderBuyerVatNumber, orderEuGoodsDestination } from '../invoice-buyer-vat'
import { EU_GOODS_SUPPLY_NOTICE, resolveInvoiceVatRules } from '@/lib/invoices/vat-rules'
import { getRevenueAccount } from '@/lib/bookkeeping/invoice-accounts'
import type { WebshopOrder } from '@/types'

type OrderFields = Pick<WebshopOrder, 'platform' | 'customer_country' | 'customer_country_taxed' | 'customer_vat_number'>

const wooOrder = (overrides: Partial<OrderFields> = {}): OrderFields => ({
  platform: 'woocommerce',
  customer_country: 'DE',
  customer_country_taxed: true,
  customer_vat_number: 'DE123456789',
  ...overrides,
})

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
    // Billed in Germany, shipped to Sweden: the number is the buyer's all the same.
    expect(orderBuyerVatNumber(wooOrder({ customer_country: 'SE' }), 'eu_business', 'DE')).toBe('DE123456789')
  })

  it('offers nothing to anyone else, or without an EU destination', () => {
    expect(orderBuyerVatNumber(wooOrder({ customer_vat_number: null }), 'eu_business', 'DE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder(), 'eu_business', 'DK')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder(), 'individual', 'DE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder(), 'swedish_business', 'SE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder({ customer_country: null }), 'eu_business', 'DE')).toBeNull()
    expect(orderBuyerVatNumber(wooOrder({ customer_country: 'NO' }), 'eu_business', 'DE')).toBeNull()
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
    const resolved = resolveInvoiceVatRules(customer, { vat_treatment: null, delivery_country: orderEuGoodsDestination(wooOrder()) })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.rules).toMatchObject({ treatment: 'reverse_charge', rate: 0, momsRuta: '35' })
    expect(resolved.rules.reverseChargeText).toBe(EU_GOODS_SUPPLY_NOTICE)
    expect(getRevenueAccount(resolved.rules.treatment, 'aktiebolag', { goods: true })).toBe('3108')
  })

  it('carries Swedish VAT when the goods stay in Sweden', () => {
    const resolved = resolveInvoiceVatRules(customer, {
      vat_treatment: null,
      delivery_country: orderEuGoodsDestination(wooOrder({ customer_country: 'SE' })),
    })
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.rules).toMatchObject({ treatment: 'standard_25', momsRuta: '05' })
  })

  it('would be a sale of services without the stated destination (ruta 39), which the route avoids', () => {
    const resolved = resolveInvoiceVatRules(customer, null)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.rules).toMatchObject({ treatment: 'reverse_charge', momsRuta: '39' })
  })
})
