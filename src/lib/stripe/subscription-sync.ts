import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { createLogger } from '@/lib/logger'
import {
  billingInvoiceSkipReason,
  deliverBillingInvoiceToInbox,
  invoiceCustomerId,
  invoiceMetadataCompanyId,
  invoiceSubscriptionId,
} from './billing-invoice-inbox'
import { paymentPackPriceId, type BillingPlan } from './client'
import { syncCompanyStripeIdentity } from './customer-identity'
import { paymentPacksOn, periodEndOf, planItemOf } from './subscription-items'
import { endPaidGrants, paidGrantExpiry, statusGrantsAccess, throwOnWriteError, writePaidGrants } from './paid-grants'
import { handleTeamCheckoutCompleted, handleTeamSubscriptionEvent, isTeamCheckout, isTeamSubscription } from './team-subscription'

export { statusGrantsAccess } from './paid-grants'

const log = createLogger('stripe/subscription-sync')

/**
 * Stripe → DB reconciliation for subscriptions. The single source of truth for
 * paid access is capability_grants(source='stripe'); this module writes those
 * grants from subscription state and removes them on cancellation
 * (freeze-and-retain: only the stripe grants are touched, never bank tokens or
 * AI data).
 */

export interface SubscriptionState {
  companyId: string
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
  status: string | null
  plan: BillingPlan | null
  currentPeriodEnd: string | null // ISO
  /**
   * Bank payment packs on the subscription (issue #132). Absent or null when
   * this installation sells no packs (STRIPE_PRICE_PAYMENTS_PACK unset): the
   * allowance row is then left as it is.
   */
  paymentPacks?: number | null
}

// The plan is read off the plan item, found by its price id: a pack item
// can come first in the list.
function planFromSubscription(sub: Stripe.Subscription): BillingPlan | null {
  const price = planItemOf(sub)?.price
  const priceId = price?.id
  if (priceId && priceId === process.env.STRIPE_PRICE_YEARLY) return 'yearly'
  if (priceId && priceId === process.env.STRIPE_PRICE_MONTHLY) return 'monthly'
  // Fallback by recurring interval if env price ids aren't wired up.
  const interval = price?.recurring?.interval
  if (interval === 'year') return 'yearly'
  if (interval === 'month') return 'monthly'
  return null
}

// The plan item's own period: with a monthly pack on a yearly plan, the
// subscription-level date is the pack's.
function periodEndIso(sub: Stripe.Subscription): string | null {
  const unix = periodEndOf(sub, planItemOf(sub))
  return unix ? new Date(unix * 1000).toISOString() : null
}

export function subscriptionToState(sub: Stripe.Subscription, companyId: string): SubscriptionState {
  return {
    companyId,
    stripeCustomerId: typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id ?? null),
    stripeSubscriptionId: sub.id,
    status: sub.status,
    plan: planFromSubscription(sub),
    currentPeriodEnd: periodEndIso(sub),
    paymentPacks: paymentPackPriceId() ? paymentPacksOn(sub) : null,
  }
}

/**
 * Mirror the company's packs into company_bank_payment_allowances, the one
 * writer of purchased_packs (the webhook, and the purchase route with the
 * subscription Stripe returned). A company without packs gets no row: 0 only
 * clears a row that exists. Throws on a failed write, so the webhook answers
 * 500 and Stripe delivers the event again.
 */
export async function applyPaymentPacks(supabase: SupabaseClient, companyId: string, packs: number): Promise<void> {
  const table = supabase.from('company_bank_payment_allowances')
  const { error } =
    packs > 0
      ? await table.upsert({ company_id: companyId, purchased_packs: packs }, { onConflict: 'company_id' })
      : await table.update({ purchased_packs: 0 }).eq('company_id', companyId)
  if (error) throw new Error(`company_bank_payment_allowances write failed: ${error.message}`)
}

/**
 * Reconcile a company's subscription state into the DB: upsert
 * company_subscriptions, then either grant or remove the stripe capability
 * grants, then mirror the bank payment packs. Idempotent: safe to run on
 * duplicate/retried events. Throws on the first failed write; the writes
 * before it are applied again, unchanged, when Stripe delivers the event again.
 */
export async function applySubscriptionState(
  supabase: SupabaseClient,
  state: SubscriptionState,
): Promise<void> {
  throwOnWriteError(
    'company_subscriptions',
    await supabase.from('company_subscriptions').upsert(
      {
        company_id: state.companyId,
        stripe_customer_id: state.stripeCustomerId,
        stripe_subscription_id: state.stripeSubscriptionId,
        status: state.status,
        plan: state.plan,
        current_period_end: state.currentPeriodEnd,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'company_id' },
    ),
  )

  if (statusGrantsAccess(state.status)) {
    await writePaidGrants(supabase, [state.companyId], 'stripe', paidGrantExpiry(state.currentPeriodEnd))
  } else {
    await endPaidGrants(supabase, state.companyId, 'stripe')
  }

  // A lapsed plan takes its packs with it: the cap falls back to the base
  // the moment access ends, whatever quantity the dead subscription lists.
  if (typeof state.paymentPacks === 'number') {
    await applyPaymentPacks(supabase, state.companyId, statusGrantsAccess(state.status) ? state.paymentPacks : 0)
  }
}

/** The one company whose row holds this subscription or customer; null when none or several do. */
async function soleCompany(
  query: PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<string | null> {
  const { data, error } = await query
  // Thrown, not read as "unknown": a guess at the company could write the
  // wrong one, and the webhook answers 500 so Stripe delivers the event again.
  if (error) throw new Error(`company_subscriptions lookup failed: ${error.message}`)
  const rows = (data ?? []) as Array<{ company_id: string }>
  return rows.length === 1 ? rows[0].company_id : null
}

/**
 * The company a subscription event is for. The mirror leads: a migration
 * reset moves the company_subscriptions row to the replacement company but
 * leaves the subscription's metadata naming the archived source, so an event
 * resolved by metadata first wrote the source's row and grants and let the
 * paying replacement's grants lapse. Metadata answers only when no single
 * row holds the subscription or its customer, as for an event that outruns
 * the row checkout writes.
 */
async function companyIdFor(
  supabase: SupabaseClient,
  ref: { subscriptionId: string | null; customerId: string | null; metadataCompanyId: string | null },
): Promise<string | null> {
  return (
    (ref.subscriptionId
      ? await soleCompany(
          supabase.from('company_subscriptions').select('company_id').eq('stripe_subscription_id', ref.subscriptionId).limit(2),
        )
      : null) ??
    (ref.customerId
      ? await soleCompany(
          supabase.from('company_subscriptions').select('company_id').eq('stripe_customer_id', ref.customerId).limit(2),
        )
      : null) ??
    ref.metadataCompanyId ??
    null
  )
}

function companyIdForSubscription(supabase: SupabaseClient, sub: Stripe.Subscription): Promise<string | null> {
  return companyIdFor(supabase, {
    subscriptionId: sub.id,
    customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
    metadataCompanyId: sub.metadata?.company_id ?? null,
  })
}

/**
 * The identity sync never fails the webhook: the access state above is what
 * the event is for, and a Stripe retry of the whole event over a customer
 * update would only repeat it. The next subscription event writes it again.
 */
async function syncIdentityBestEffort(
  supabase: SupabaseClient,
  stripe: Stripe,
  companyId: string,
  customerId: string | null,
): Promise<void> {
  try {
    await syncCompanyStripeIdentity(supabase, companyId, { stripe, customerId })
  } catch (err) {
    log.error('writing the company identity onto its Stripe customer failed', err as Error, { companyId })
  }
}

/**
 * The subscription as Stripe holds it now, not the copy the event carried. A
 * failed write answers 500 and Stripe delivers that event again, possibly
 * after a later event of the same subscription has been applied: the event's
 * own copy would then roll the state back (a "created" event still
 * 'incomplete', delivered again after the 'active' update, would remove the
 * new payer's grants). Re-read, every delivery applies the same, current
 * state (crm#1736). A subscription Stripe no longer has is left with the copy.
 */
async function currentSubscription(stripe: Stripe, carried: Stripe.Subscription): Promise<Stripe.Subscription> {
  try {
    return await stripe.subscriptions.retrieve(carried.id)
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'resource_missing') return carried
    throw err
  }
}

/**
 * Route a verified Stripe event to a state reconciliation. Subscription
 * lifecycle events set access; a paid invoice is filed into the paying
 * company's Inkorg; everything else is a no-op (already ack'd 200).
 */
export async function handleStripeEvent(
  supabase: SupabaseClient,
  stripe: Stripe,
  event: Stripe.Event,
): Promise<void> {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object as Stripe.Checkout.Session
      if (session.mode !== 'subscription' || !session.subscription) return
      // A byrå's checkout for its client companies is the byrå's own
      // subscription, never a company's: routed before any company id is read.
      if (isTeamCheckout(session)) {
        await handleTeamCheckoutCompleted(supabase, stripe, session)
        return
      }
      const sub = await stripe.subscriptions.retrieve(session.subscription as string)
      const companyId =
        session.metadata?.company_id ??
        session.client_reference_id ??
        sub.metadata?.company_id ??
        null
      if (companyId) await applySubscriptionState(supabase, subscriptionToState(sub, companyId))
      return
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const sub = await currentSubscription(stripe, event.data.object as Stripe.Subscription)
      if (isTeamSubscription(sub)) {
        await handleTeamSubscriptionEvent(supabase, stripe, sub)
        return
      }
      const companyId = await companyIdForSubscription(supabase, sub)
      if (!companyId) return
      const state = subscriptionToState(sub, companyId)
      await applySubscriptionState(supabase, state)
      // Keep the customer's name, address and tax IDs the company's own
      // (crm#1378). A renewal sends this event while its invoice is still a
      // draft, which takes the customer's details when it is finalized.
      if (event.type !== 'customer.subscription.deleted' && statusGrantsAccess(state.status)) {
        await syncIdentityBestEffort(supabase, stripe, companyId, state.stripeCustomerId)
      }
      return
    }
    case 'invoice.paid': {
      // Our own invoice is the underlag of the company's card payment (PH 191):
      // filed into the paying company's Inkorg, resolved as the subscription
      // events resolve it, for match on arrival to pair with the bank row.
      const invoice = event.data.object as Stripe.Invoice
      if (billingInvoiceSkipReason(invoice)) return
      const companyId = await companyIdFor(supabase, {
        subscriptionId: invoiceSubscriptionId(invoice),
        customerId: invoiceCustomerId(invoice),
        metadataCompanyId: invoiceMetadataCompanyId(invoice),
      })
      if (!companyId) return
      await deliverBillingInvoiceToInbox(supabase, stripe, { invoice, companyId })
      return
    }
    default:
      // invoice.payment_failed etc.: Stripe also emits subscription.updated
      // (-> past_due / canceled), which the cases above handle. No-op here.
      return
  }
}
