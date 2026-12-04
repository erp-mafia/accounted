import type { ClientAccessState, TeamLicence } from './access-state'
import { byraPriceIsFlat, byraTotalOre, byraUnitOreAt, companyOwnOre, type ByraPrice } from './price'

/**
 * The byrå's access choices as the server hands them to the client list
 * (Klienter): plain data, no server imports, so client components read it.
 */

export interface ByraPriceView {
  interval: 'month' | 'year'
  /** The price per company at the next company count, öre exkl. moms. */
  unitOre: number
  /** One price per company whatever the count (no tiers). */
  flat: boolean
  /** What the byrå pays per interval now, and with one company more, öre exkl. moms. */
  totalNowOre: number
  totalNextOre: number
}

export interface ClientsAccessView {
  licence: TeamLicence
  companies: Record<string, { state: ClientAccessState; clientContacts: number }>
  /** Companies the byrå pays for now. */
  paidCount: number
  /** The byrå's subscription charges (active or trialing): a company joins it at once. Otherwise the next goes through Checkout. */
  subscriptionLive: boolean
  /** Null when Stripe could not be asked for the price: nothing is sold on a guess. */
  price: ByraPriceView | null
  /** What a client company pays when it pays itself (client-price.ts); null when Stripe could not say. */
  companyPrice: CompanyOwnPriceView | null
  /** The byrå's owners and admins choose; members only see the column. */
  canManage: boolean
}

export interface CompanyOwnPriceView {
  interval: 'month' | 'year'
  /** Öre exkl. moms per interval. */
  amountOre: number
}

export function companyOwnPriceView(price: ByraPrice | null): CompanyOwnPriceView | null {
  return price ? { interval: price.interval, amountOre: companyOwnOre(price) } : null
}

export function byraPriceView(price: ByraPrice | null, paidCount: number): ByraPriceView | null {
  if (!price) return null
  return {
    interval: price.interval,
    unitOre: byraUnitOreAt(price, paidCount + 1),
    flat: byraPriceIsFlat(price),
    totalNowOre: byraTotalOre(price, paidCount),
    totalNextOre: byraTotalOre(price, paidCount + 1),
  }
}
