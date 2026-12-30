import type { WebshopOrder, WebshopStoreSettings } from '@/types'
import { bookingBreakdown, unsupportedVatRates } from './booking-lines'
import {
  OSS_VAT_ACCOUNT,
  SWEDISH_RULE_RATES,
  isEuRuleCountry,
  isOssRule,
  routeOrderBuckets,
  routedCountryOf,
  type RoutableOrder,
} from './country-routing'

/** Why an order's VAT is not Swedish, for the person who asked for an invoice. */
export interface OrderVatAbroad {
  /** The country the sale is taxed in, when the row carries it (routedCountryOf). */
  country: string | null
  /** The order's rates that Sweden does not have, ascending. Empty when only the store's rules tell (25 % to Denmark). */
  rates: number[]
  /** Bokför books its VAT on the OSS account, so the OSS underlag counts the sale. */
  oss: boolean
}

/** The order says that a business bought: a VAT number or a company name. One that says neither may still be from a business. */
export function isBusinessOrder(order: Partial<Pick<WebshopOrder, 'customer_vat_number' | 'customer_company'>>): boolean {
  return Boolean(order.customer_vat_number || order.customer_company?.trim())
}

/**
 * Whether the order carries another country's VAT, which an invoice made from
 * it cannot state: the draft takes Swedish rates only, and books on the
 * Swedish accounts (rutor 05 and 10-12). Bokför books such an order on the
 * accounts its store chose for the country; without such a choice it warns
 * that the suggested lines must be changed. Null for an order an invoice can
 * be made from. True when
 *
 *   - a bucket or a line has a rate Sweden does not have (25.5 % to Finland),
 *     whatever the store has chosen; or
 *   - the store's rule for the country books the VAT on accounts of its own
 *     (OSS, or VAT owed outside the EU). That is the only sign where the
 *     country has a rate Sweden has too: 25 % to Denmark is Danish VAT in a
 *     store that reports OSS and Swedish VAT in one below the threshold. An
 *     order without a VAT split is asked about at 25 %, the rate its draft
 *     would get.
 *
 * The store's rule says nothing of an amount without VAT: an export or a sale
 * to an EU business is invoiced at 0 %. Nor does a rule for an EU country
 * decide for a business buyer, one who gave a VAT number or a company name: a
 * sale to a business that is taxed on its own purchases from other EU
 * countries is no distance sale to report in OSS (ML 2 kap. 7 §), and a
 * business must get an invoice (ML 17 kap. 10 §), so its draft is made and
 * reviewed. Outside the EU there is no such exception: VAT the store owes
 * Norway is not Swedish whoever bought. A row that names no company does not
 * say that there is none; the invoice dialog asks, and the route goes by the
 * customer the invoice is for.
 */
export function orderVatAbroad(
  order: RoutableOrder &
    Pick<WebshopOrder, 'vat_breakdown' | 'total' | 'total_tax' | 'line_items'> &
    Partial<Pick<WebshopOrder, 'customer_vat_number' | 'customer_company'>>,
  settings: Pick<WebshopStoreSettings, 'country_account_rules'> | null | undefined,
): OrderVatAbroad | null {
  const split = bookingBreakdown(order)
  const rates = unsupportedVatRates([
    ...split,
    ...order.line_items.flatMap(({ vat_rate }) => (vat_rate === null ? [] : [{ rate: vat_rate }])),
  ])
  // Only an order with VAT lacks a split (fallbackVatBreakdown).
  const asked =
    split.length > 0
      ? split
      : [{ rate: SWEDISH_RULE_RATES[0], net: order.total - order.total_tax, tax: order.total_tax }]
  const rules = routeOrderBuckets(order, asked, settings?.country_account_rules).buckets.flatMap(({ bucket, rule }) =>
    rule?.mode === 'accounts' && bucket.tax !== 0 ? [rule] : [],
  )
  if (rates.length === 0 && rules.every((rule) => isBusinessOrder(order) && isEuRuleCountry(rule.country))) return null
  return {
    country: routedCountryOf(order),
    rates,
    // Bokför leaves the VAT of an order without a split for the user to add.
    oss: split.length > 0 && rules.some((rule) => isOssRule(rule) && rule.vat_account === OSS_VAT_ACCOUNT),
  }
}
