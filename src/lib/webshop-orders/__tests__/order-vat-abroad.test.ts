import { describe, expect, it } from 'vitest'
import type { WebshopOrder, WebshopStoreSettings } from '@/types'
import { NO_OSS_PRESET_RULES, OSS_PRESET_RULES } from '../country-routing'
import { orderVatAbroad } from '../order-vat-abroad'

type Order = Parameters<typeof orderVatAbroad>[0]

/** A paid order of 100 net to `country` at `rate`, as a synced WooCommerce row holds it. */
function order(country: string | null, rate: number, over: Partial<WebshopOrder> = {}): Order {
  const tax = rate
  return {
    platform: 'woocommerce',
    customer_country: country,
    customer_country_taxed: true,
    total: 100 + tax,
    total_tax: tax,
    vat_breakdown: [{ rate, net: 100, tax }],
    line_items: [{ name: 'Produkt', quantity: 1, total: 100, total_tax: tax, vat_rate: rate }],
    ...over,
  } as Order
}
const store = (country_account_rules: WebshopStoreSettings['country_account_rules']) => ({ country_account_rules })
const OSS = store([...OSS_PRESET_RULES])

describe('orderVatAbroad', () => {
  it.each([
    ['a Swedish order', 'SE', 25],
    ['an order without a country', null, 12],
    ['an export without VAT', 'US', 0],
    ['a sale without VAT to an EU business', 'DE', 0],
  ])('is null for %s, also in a store that reports OSS', (_what, country, rate) => {
    expect(orderVatAbroad(order(country, rate), OSS)).toBeNull()
  })

  it.each([
    [25.5, 'FI'],
    [19, 'DE'],
  ])('names the country and the rate of an order at %s %% to %s, whatever the store has chosen', (rate, country) => {
    expect(orderVatAbroad(order(country, rate), OSS)).toEqual({ country, rates: [rate], oss: true })
    expect(orderVatAbroad(order(country, rate), null)).toEqual({ country, rates: [rate], oss: false })
  })

  it.each([
    ['DK', 25],
    ['HR', 25],
    ['AT', 12],
  ])('knows the VAT of %s by the store reporting OSS when its rate (%s %%) is a Swedish one too', (country, rate) => {
    expect(orderVatAbroad(order(country, rate), OSS)).toEqual({ country, rates: [], oss: true })
  })

  it('leaves the same order alone where the store charges Swedish VAT on EU sales, or has not said', () => {
    expect(orderVatAbroad(order('DK', 25), store([...NO_OSS_PRESET_RULES]))).toBeNull()
    expect(orderVatAbroad(order('DK', 25), store([]))).toBeNull()
    expect(orderVatAbroad(order('DK', 25), null)).toBeNull()
  })

  it('counts VAT owed outside the EU on accounts the store chose, and does not call it OSS', () => {
    const voec = store([{ country: 'NO', vat_rate: null, mode: 'accounts', revenue_account: '3105', vat_account: '2890' }])
    expect(orderVatAbroad(order('NO', 25), voec)).toEqual({ country: 'NO', rates: [], oss: false })
    // Norwegian VAT is not Swedish for a business either: the draft would put it in rutor 05 and 10.
    expect(orderVatAbroad(order('NO', 25, { customer_company: 'Eksempel AS' }), voec)).toEqual({ country: 'NO', rates: [], oss: false })
    const catchAll = store([{ country: 'NON_EU', vat_rate: null, mode: 'accounts', revenue_account: '3105', vat_account: '2890' }])
    expect(orderVatAbroad(order('NO', 25, { customer_company: 'Eksempel AS' }), catchAll)?.country).toBe('NO')
  })

  it('does not call it OSS where the rule books the VAT of a registration abroad', () => {
    const registered = store([{ country: 'DE', vat_rate: null, mode: 'accounts', revenue_account: '3109', vat_account: '2675' }])
    expect(orderVatAbroad(order('DE', 19), registered)).toEqual({ country: 'DE', rates: [19], oss: false })
  })

  it('names no country where the row does not carry the one the sale is taxed in', () => {
    // A row synced before the shipping address was read holds the billing country.
    expect(orderVatAbroad(order('FI', 25.5, { customer_country_taxed: false }), OSS)).toEqual({ country: null, rates: [25.5], oss: false })
    expect(orderVatAbroad(order('FI', 24, { platform: 'zettle' }), null)).toEqual({ country: null, rates: [24], oss: false })
    expect(orderVatAbroad(order('DK', 25, { customer_country_taxed: false }), OSS)).toBeNull()
  })

  it('reads the rates of the lines too: the invoice is made from them', () => {
    expect(orderVatAbroad(order('FI', 25.5, { vat_breakdown: [] }), null)?.rates).toEqual([25.5])
    // Lines that do not make up the order give no breakdown, but still name their rate.
    expect(orderVatAbroad(order('SE', 24, { vat_breakdown: [], total: 500 }), null)?.rates).toEqual([24])
    expect(orderVatAbroad(order('SE', 25, { vat_breakdown: [], line_items: [] }), null)).toBeNull()
  })

  it.each([
    ['no lines', []],
    ['lines without a rate', [{ name: 'Produkt', quantity: 1, total: 100, total_tax: 25, vat_rate: null }]],
  ])('knows an OSS order without a VAT split (%s) by the rule for its country', (_what, line_items) => {
    const noSplit = (country: string) => order(country, 25, { vat_breakdown: [], line_items })
    // Bokför leaves its VAT for the user to add, so nothing is promised about the OSS underlag.
    expect(orderVatAbroad(noSplit('DK'), OSS)).toEqual({ country: 'DK', rates: [], oss: false })
    expect(orderVatAbroad(noSplit('DK'), store([...NO_OSS_PRESET_RULES]))).toBeNull()
    expect(orderVatAbroad(noSplit('SE'), OSS)).toBeNull()
  })

  it.each([
    ['a VAT number', { customer_vat_number: 'DK12345678' }],
    ['a company name', { customer_company: 'Eksempel ApS' }],
  ])('leaves a buyer with %s an invoice, unless the rate itself is foreign', (_what, business) => {
    expect(orderVatAbroad(order('DK', 25, business), OSS)).toBeNull()
    // Bokför books it on the OSS accounts, whoever bought.
    expect(orderVatAbroad(order('DE', 19, business), OSS)).toEqual({ country: 'DE', rates: [19], oss: true })
  })

  it('does not take an empty company name for a business', () => {
    expect(orderVatAbroad(order('DK', 25, { customer_company: ' ' }), OSS)?.country).toBe('DK')
  })

  it('takes an order with one Swedish rate and one foreign rate as VAT abroad', () => {
    const mixed = order('FI', 14, {
      total: 239.5,
      total_tax: 39.5,
      vat_breakdown: [{ rate: 25.5, net: 100, tax: 25.5 }, { rate: 14, net: 100, tax: 14 }],
    })
    expect(orderVatAbroad(mixed, null)?.rates).toEqual([14, 25.5])
  })
})
