import { COUNTRY_SWEDEN, carriesTaxedCountry, orderSupplyOf } from '@/lib/webshop-orders/country-routing'
import {
  checkCountryConsistency,
  isEuGoodsDestination,
  isEuTradeVatPrefix,
  normalizeCountryCode,
  vatNumberCountryPrefix,
} from '@/lib/vat/country-codes'
import { compactVatNumber } from '@/lib/invariants/vat-number'
import { parseVatNumber } from '@/lib/vat/vies-client'
import type { Customer, CustomerType, WebshopOrder } from '@/types'

type OrderTaxFields = Pick<
  WebshopOrder,
  'platform' | 'customer_country' | 'customer_country_taxed' | 'total_tax' | 'line_items' | 'vat_breakdown'
>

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

/** The store charged no VAT on the order: no tax, and no line or bucket at a rate. */
function chargedNoVat(order: Pick<WebshopOrder, 'total_tax' | 'line_items' | 'vat_breakdown'>): boolean {
  return (
    order.total_tax === 0 &&
    order.line_items.every((item) => (item.vat_rate ?? 0) === 0) &&
    order.vat_breakdown.every((bucket) => bucket.rate === 0)
  )
}

/**
 * The destination a draft for a buyer with a VIES-confirmed number may
 * state, when the store's own charge agrees with it: Swedish VAT on goods
 * that stay in Sweden, none on goods sent to another member state. Where it
 * does not (a plugin that charged Swedish VAT on goods sent abroad, or
 * exempted goods kept here), what the buyer paid fits neither treatment, so
 * that order's draft and card stay as before.
 */
function statedGoodsDestination(order: OrderTaxFields): string | null {
  const destination = orderEuGoodsDestination(order)
  if (!destination) return null
  const staysInSweden = destination === COUNTRY_SWEDEN
  return staysInSweden !== chargedNoVat(order) ? destination : null
}

/** A VAT number as the sync stores it: compacted, with VIES's prefix (Greece EL). */
function viesFormOf(vatNumber: string): string | null {
  const parsed = parseVatNumber(compactVatNumber(vatNumber))
  return parsed ? `${parsed.viesPrefix}${parsed.vatNumber}` : null
}

/**
 * The buyer's VAT number from the store's checkout that the customer an
 * invoice is made for may get, once VIES confirms it (create-from-webshop-order.ts):
 * on an EU business whose billing country the number's prefix names (the
 * customer form's rule), for goods whose destination the invoice can state
 * (statedGoodsDestination).
 * The buyer having given the seller its number is the condition in ML 10
 * kap. 43 § p. 2. Anything else is null, and the card gets no number, as
 * before.
 */
export function orderBuyerVatNumber(
  order: OrderTaxFields & Pick<WebshopOrder, 'customer_vat_number'>,
  customerType: CustomerType,
  customerCountry: string,
): string | null {
  const vatNumber = order.customer_vat_number
  if (!vatNumber || customerType !== 'eu_business' || !statedGoodsDestination(order)) return null
  return checkCountryConsistency({ partyType: customerType, country: customerCountry, vatNumber }) === null
    ? vatNumber
    : null
}

/**
 * The number an EU business already in the register, without one of its own,
 * may get from the order (orderBuyerVatNumber); the card's country, else the
 * order's billing country, is the one the prefix must name. Null for goods
 * that stay in Sweden, whose draft has Swedish VAT with or without it, for an
 * order with nothing to ship (its draft states no destination), and for one
 * that names no company to hold against the card. The dialog offers it on the
 * same answer.
 */
export function orderVatNumberForCard(
  order: OrderTaxFields &
    Pick<WebshopOrder, 'customer_vat_number' | 'customer_company' | 'customer_address_country'> &
    Partial<Pick<WebshopOrder, 'ships_nothing'>>,
  cardCountry: string | null = null,
): string | null {
  if (!order.customer_company?.trim() || orderSupplyOf(order) === 'services') return null
  if (orderEuGoodsDestination(order) === COUNTRY_SWEDEN) return null
  return orderBuyerVatNumber(order, 'eu_business', cardCountry || order.customer_address_country || order.customer_country || '')
}

/**
 * The delivery_country a draft made from the order states for its customer:
 * where the goods go (statedGoodsDestination), when the customer is an EU
 * business whose VIES-confirmed number is the one the buyer gave at this
 * order's checkout. That holds for the card Skapa faktura creates with the
 * number and for the same buyer's card on a later order, matched by e-mail
 * or chosen: without the destination its validated number would make the
 * draft a sale of services (ruta 39, 3308). Null for every other customer
 * and order, whose draft is as before, and for a card whose number the
 * invoice rules would not take as another member state's as it is written
 * (a Greek number stored as GR, a Swedish one): stating a destination there
 * would make the draft fail where it was made before. A seller outside the
 * VAT register states no destination at all; the route checks that.
 *
 * An order with nothing to ship (ships_nothing) states none either: no goods
 * leave Sweden, so the sale cannot be an unionsintern varuleverans, which
 * needs the goods transported to another member state (ruta 35, 3108). To a
 * business in another EU country it is a service under huvudregeln, taxed
 * where the buyer is established and invoiced without VAT with the buyer's
 * number (ML 6 kap. 33 §; ruta 39, 3308), which is what the card's own rule
 * drafts once no destination is stated. Source: .claude/skills/swedish-vat,
 * references/vat-compliance-reference.md, 2.2 Trade in services within EU,
 * 2.3 Trade in goods within EU and 7 Section E (rutor 35 and 39).
 */
export function orderInvoiceDeliveryCountry(
  order: OrderTaxFields & Pick<WebshopOrder, 'customer_vat_number'> & Partial<Pick<WebshopOrder, 'ships_nothing'>>,
  customer: Pick<Customer, 'customer_type' | 'vat_number' | 'vat_number_validated'>,
): string | null {
  if (orderSupplyOf(order) === 'services') return null
  if (!order.customer_vat_number || customer.customer_type !== 'eu_business') return null
  if (!customer.vat_number_validated || !customer.vat_number) return null
  if (!isEuTradeVatPrefix(vatNumberCountryPrefix(customer.vat_number))) return null
  if (viesFormOf(customer.vat_number) !== order.customer_vat_number) return null
  return statedGoodsDestination(order)
}
