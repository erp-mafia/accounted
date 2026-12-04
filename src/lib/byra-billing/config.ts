import { isSelfHosted } from '@/lib/env/public-flags'

/**
 * A byrå's own billing for client companies: the byrå pays for the companies
 * it chooses, on one Stripe subscription whose quantity is their number, or
 * asks a company to start its own subscription.
 *
 * Off until an operator creates the byrå's price in Stripe and sets
 * STRIPE_PRICE_BYRA_COMPANY to its id: the price, per unit or in volume
 * tiers, is read from Stripe and never written here. While it is off nothing
 * of this shows: no access column, no test notice, no billing page.
 */

/** The Stripe Price id a byrå pays per client company, or undefined while none is set. */
export function byraCompanyPriceId(): string | undefined {
  return process.env.STRIPE_PRICE_BYRA_COMPANY?.trim() || undefined
}

/**
 * Whether a byrå may already pay for client companies here: a hosted
 * installation with Stripe. Wider than byraBillingConfigured on purpose: a
 * company deleted after the byrå price was taken away still leaves the
 * byrå's subscription.
 */
export function byraPaymentsPossible(): boolean {
  return !isSelfHosted() && Boolean(process.env.STRIPE_SECRET_KEY)
}

/** Whether byråer can choose and pay for client companies on this installation. */
export function byraBillingConfigured(): boolean {
  return !isSelfHosted() && Boolean(process.env.STRIPE_SECRET_KEY) && Boolean(byraCompanyPriceId())
}
