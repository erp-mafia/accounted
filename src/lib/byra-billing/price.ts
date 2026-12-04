import type Stripe from 'stripe'
import { createLogger } from '@/lib/logger'

const log = createLogger('byra-billing/price')

/**
 * What a byrå pays per client company, read from the Stripe Price
 * (STRIPE_PRICE_BYRA_COMPANY). The price is set in Stripe and nowhere else:
 * a flat amount per company, or volume or graduated tiers by the number of
 * companies. Amounts are öre, exkl. moms (the price is tax-exclusive and
 * Stripe Tax adds the moms).
 */

export interface ByraPriceTier {
  /** The last company count of the tier; null for the open-ended last tier. */
  upTo: number | null
  unitOre: number
  flatOre: number
}

export type ByraPriceScheme =
  | { kind: 'per_unit'; unitOre: number }
  | { kind: 'tiered'; mode: 'volume' | 'graduated'; tiers: ByraPriceTier[] }

export interface ByraPrice {
  currency: string
  interval: 'month' | 'year'
  scheme: ByraPriceScheme
}

function wholeOre(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * The price as the byrå pages read it, or null when it is not one they can
 * show exactly: not in kronor, not recurring every month or every year, a
 * transformed quantity, a metered or fractional öre amount, or tiers without
 * amounts. Null is shown as "price
 * could not be read" and nothing is sold, never as a guess.
 */
export function byraPriceFromStripe(price: Stripe.Price): ByraPrice | null {
  if (price.currency !== 'sek') return null
  const interval = price.recurring?.interval
  if (interval !== 'month' && interval !== 'year') return null
  // Every third month, or a quantity divided before it is priced, would be
  // shown as a monthly price per company it is not.
  if ((price.recurring?.interval_count ?? 1) !== 1) return null
  if (price.transform_quantity) return null
  if (price.recurring?.usage_type === 'metered') return null
  if (price.billing_scheme === 'tiered') {
    const mode = price.tiers_mode
    if ((mode !== 'volume' && mode !== 'graduated') || !price.tiers?.length) return null
    const tiers: ByraPriceTier[] = []
    for (const tier of price.tiers) {
      // An amount given only in fractions of an öre (unit_amount_decimal) is
      // not one the pages can show exactly: no price rather than a low one.
      if ((tier.unit_amount === null && tier.unit_amount_decimal) || (tier.flat_amount === null && tier.flat_amount_decimal)) return null
      const unitOre = tier.unit_amount === null ? 0 : wholeOre(tier.unit_amount)
      const flatOre = tier.flat_amount === null ? 0 : wholeOre(tier.flat_amount)
      if (unitOre === null || flatOre === null) return null
      tiers.push({ upTo: tier.up_to ?? null, unitOre, flatOre })
    }
    return { currency: price.currency, interval, scheme: { kind: 'tiered', mode, tiers } }
  }
  const unitOre = wholeOre(price.unit_amount)
  if (unitOre === null) return null
  return { currency: price.currency, interval, scheme: { kind: 'per_unit', unitOre } }
}

/** The tier a company count falls in: the first whose upTo reaches it. */
function tierFor(tiers: readonly ByraPriceTier[], quantity: number): ByraPriceTier {
  return tiers.find((tier) => tier.upTo === null || quantity <= tier.upTo) ?? tiers[tiers.length - 1]!
}

/** What the byrå pays per interval for `quantity` companies, in öre exkl. moms. No companies cost nothing. */
export function byraTotalOre(price: ByraPrice, quantity: number): number {
  if (quantity <= 0) return 0
  const { scheme } = price
  if (scheme.kind === 'per_unit') return scheme.unitOre * quantity
  if (scheme.mode === 'volume') {
    const tier = tierFor(scheme.tiers, quantity)
    return tier.unitOre * quantity + tier.flatOre
  }
  let total = 0
  let counted = 0
  for (const tier of scheme.tiers) {
    if (counted >= quantity) break
    const upTo = tier.upTo === null ? quantity : Math.min(tier.upTo, quantity)
    const units = upTo - counted
    if (units > 0) total += tier.unitOre * units + tier.flatOre
    counted = upTo
  }
  return total
}

/**
 * What a byrå's client company pays per interval on a subscription of its
 * own, in öre exkl. moms: the byrå price for one company (client-price.ts).
 */
export function companyOwnOre(price: ByraPrice): number {
  return byraTotalOre(price, 1)
}

/** The price per company at a company count: the tier's unit amount it falls in. */
export function byraUnitOreAt(price: ByraPrice, quantity: number): number {
  const { scheme } = price
  if (scheme.kind === 'per_unit') return scheme.unitOre
  return tierFor(scheme.tiers, Math.max(1, quantity)).unitOre
}

/** Whether the price per company is the same at every count (no tiers): the pages then name it alone. */
export function byraPriceIsFlat(price: ByraPrice): boolean {
  return price.scheme.kind === 'per_unit'
}

const CACHE_MS = 10 * 60 * 1000
const cached = new Map<string, { at: number; value: ByraPrice | null }>()

/**
 * A byrå price, kept for ten minutes per server instance and price: the
 * client list shows it on every load, and a byrå that subscribed before the
 * byrå price changed keeps its own. Null when Stripe cannot be asked or the
 * price is not one the pages can show (byraPriceFromStripe); a failure is
 * not kept.
 */
export async function loadByraPrice(stripe: Stripe, priceId: string, now = Date.now()): Promise<ByraPrice | null> {
  const hit = cached.get(priceId)
  if (hit && now - hit.at < CACHE_MS) return hit.value
  try {
    const price = await stripe.prices.retrieve(priceId, { expand: ['tiers'] })
    const value = byraPriceFromStripe(price)
    if (!value) log.warn('byrå price is not one the pages can show', { priceId, billingScheme: price.billing_scheme })
    cached.set(priceId, { at: now, value })
    return value
  } catch (err) {
    log.warn('byrå price read failed', { priceId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/** Test seam: forget the kept prices. */
export function resetByraPriceCache(): void {
  cached.clear()
}
