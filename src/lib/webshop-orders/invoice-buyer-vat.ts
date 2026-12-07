import { carriesTaxedCountry } from '@/lib/webshop-orders/country-routing'
import { checkCountryConsistency, isEuGoodsDestination, normalizeCountryCode } from '@/lib/vat/country-codes'
import type { CustomerType, WebshopOrder } from '@/types'

/**
 * Where the goods of a webshop order go, as an invoice made from it states
 * them (the invoice's delivery_country): the country the order is taxed in
 * (taxedCountryOf), the one Bokför books it on, when the row carries it and
 * it lies in the EU goods VAT area. Sweden included: goods that stay here
 * carry Swedish VAT whoever buys them. Null for an order without a known
 * destination (a local pickup, a row synced before the sync read the
 * shipping address) and for goods leaving the EU.
 *
 * Stating it is what makes a sale to a VIES-confirmed EU business an
 * unionsintern varuleverans (ML 10 kap. 42-43 §§, ruta 35, 3108) instead of
 * the customer card's services rule (ruta 39, 3308). WooCommerce does not
 * say per line whether an order ships, so its orders are goods here, as
 * Bokför books them.
 */
export function orderEuGoodsDestination(
  order: Pick<WebshopOrder, 'platform' | 'customer_country' | 'customer_country_taxed'>,
): string | null {
  if (!carriesTaxedCountry(order)) return null
  const country = normalizeCountryCode(order.customer_country)
  return country && isEuGoodsDestination(country) ? country : null
}

/**
 * The buyer's VAT number from the store's checkout that a customer created
 * from the order may get, once VIES confirms it: on an EU business whose
 * billing country the number's prefix names (the customer form's rule), for
 * goods with an EU destination the invoice can state. The buyer having given
 * the seller its number is the condition in ML 10 kap. 43 § p. 2. Anything
 * else is null, and the card gets no number, as before.
 */
export function orderBuyerVatNumber(
  order: Pick<WebshopOrder, 'platform' | 'customer_vat_number' | 'customer_country' | 'customer_country_taxed'>,
  customerType: CustomerType,
  customerCountry: string,
): string | null {
  const vatNumber = order.customer_vat_number
  if (!vatNumber || customerType !== 'eu_business' || !orderEuGoodsDestination(order)) return null
  return checkCountryConsistency({ partyType: customerType, country: customerCountry, vatNumber }) === null
    ? vatNumber
    : null
}
