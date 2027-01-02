import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { confinementOf } from '@/lib/auth/confined-role'
import { createServiceClient } from '@/lib/supabase/server'
import type { ActiveCompanyFacts } from '@/lib/company/active-company'
import { requireCompanyId } from '@/lib/company/context'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { getStripe, isStripeConfigured } from '@/lib/stripe/client'
import { isCancelling, planItemOf, sekAmountOf } from '@/lib/stripe/subscription-items'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { getTeamAgreement, type TeamAgreement } from '@/lib/entitlements/team-agreement'
import { readByraPayRequest } from '@/lib/byra-billing/actions'
import { byraBillingConfigured } from '@/lib/byra-billing/config'
import { byraClientPrice } from '@/lib/byra-billing/client-price'
import {
  getCompanyEntitlements,
  type EntitlementCoverage,
  type EntitlementState,
} from '@/lib/entitlements/has-capability'
import { createLogger } from '@/lib/logger'

const log = createLogger('api/billing/status')

/**
 * What Stripe says about a paying company's subscription, asked live once per
 * read.
 *
 * chargeDue: whether the subscription will still be charged at its period
 * end, and as what: 'trialing' (the deferred first charge when the trial
 * ends) or 'active' (the renewal). company_subscriptions does not record a
 * pending cancellation, and a portal cancellation takes effect at period end
 * by default, so a cancelled subscription keeps its status in the row until
 * it lapses without a charge. The caller claims a date only when this matches
 * the row's status.
 *
 * amountExVat: what the subscription itself costs per interval, in SEK exkl.
 * moms. The list price went up on 2026-10-22 while every earlier
 * subscription kept its Stripe price, so the plan row shows this amount and
 * never the list price.
 *
 * Any doubt (a Stripe error, a pending cancellation, a live status other than
 * trialing or active, a price in another currency) counts as no / unknown:
 * the card then makes no claim.
 */
async function readSubscription(
  subscriptionId: string,
  companyId: string,
): Promise<{ chargeDue: 'trialing' | 'active' | null; amountExVat: number | null }> {
  try {
    const sub = await getStripe().subscriptions.retrieve(subscriptionId)
    // The plan's own item, by price id: a bank payments pack item can be listed first.
    const amountExVat = sekAmountOf(planItemOf(sub)?.price)
    const chargeDue = !isCancelling(sub) && (sub.status === 'trialing' || sub.status === 'active') ? sub.status : null
    return { chargeDue, amountExVat }
  } catch (err) {
    log.warn('subscription read failed', err as Error, { companyId })
    return { chargeDue: null, amountExVat: null }
  }
}

/**
 * Billing status for the client-rendered billing section (Settings →
 * Abonnemang, a client component). Returns whether the
 * company is paying, whether Stripe checkout is configured, and the trial expiry
 * (for the days-left urgency banner). Read-only.
 *
 * "Paid" is defined once, in getCompanyEntitlements: this route only relays
 * its answer. `coverage` says how the company is covered (subscription, team,
 * agreement), so a company paying by invoice or on a comp grant gets an
 * "Ingår i ditt avtal" state instead of the upgrade pitch. `isPaying` stays
 * for compatibility and means a Stripe subscription (the manage view).
 *
 * WL-10: a non-paying company covered by its byrå team's agreement (active
 * team-scoped manual grant) additionally gets `teamAgreement: { teamName }`,
 * which the settings surface renders as "Ingår i <byråns namn>s avtal"
 * instead of the upgrade pitch. Additive field: absent for everyone else.
 */
export async function GET() {
  const { user, supabase, error } = await requireAuth()
  if (error) return error

  let companyId: string | null = null
  const resolved: ActiveCompanyFacts = {}
  try {
    companyId = await requireCompanyId(supabase, user.id, resolved)
  } catch {
    companyId = null
  }

  // A confined role opens no billing page, and this answers from the service
  // role too: refused as at every route outside the role's own.
  const refusal = confinementOf(resolved.role)?.refusal
  if (refusal) {
    return errorResponseFromCode('FORBIDDEN', log, {
      messageSv: refusal.messageSv,
      messageEn: refusal.messageEn,
      details: { code: refusal.code },
    })
  }

  // Demo accounts (anonymous user or sandbox company) can't check out, so the
  // client hides the upgrade CTA rather than showing a button that only errors.
  let isDemo = user.is_anonymous === true
  if (companyId && !isDemo) {
    isDemo = await isSandboxCompany(supabase, companyId)
  }

  let isPaying = false
  let trialEndsAt: string | null = null
  let entitlementState: EntitlementState = 'none'
  let coverage: EntitlementCoverage | null = null
  let teamAgreement: TeamAgreement | null = null
  // The company's byrå asked it to pay its own subscription. Additive field:
  // absent for everyone else.
  let byraRequest: { teamName: string; testEndsAt: string | null; chargeFrom: string | null } | null = null
  // A company inside a byrå is sold the byrå price per company
  // (lib/byra-billing/client-price.ts): what its sell view shows and its
  // checkout charges. 'unknown' when the price, or whether the company is a
  // byrå's client, could not be read: checkout then refuses, so the page
  // shows no price to buy at. Additive field: absent for everyone else.
  let byraPrice: { plan: 'monthly' | 'yearly'; amountExVat: number } | 'unknown' | null = null
  // The paying company's interval, so the plan card shows the price it pays.
  let subscriptionPlan: 'monthly' | 'yearly' | null = null
  // A subscription started during the product trial stays Stripe 'trialing'
  // until the deferred first charge (billing/checkout sets trial_end), and its
  // current_period_end is that charge date. The entitlement read nulls
  // trialEndsAt once the stripe grant lands, so this is the only date the
  // paying card can show. Additive field: absent for everyone else.
  // That deferral is the only trial we create. A trial added by hand in the
  // Stripe dashboard to a subscription that was already charged would also
  // read as a first charge here; the date is still the next charge.
  let firstChargeAt: string | null = null
  // An active subscription's next renewal: its current_period_end, under the
  // same live no-cancellation check. Additive field: absent for everyone else.
  let renewsAt: string | null = null
  // What the paying company's own subscription costs per interval (SEK exkl.
  // moms), read from Stripe. Absent when unknown: the card then shows no
  // amount rather than a list price the company does not pay.
  let subscriptionAmountExVat: number | null = null
  if (companyId) {
    const entitlements = await getCompanyEntitlements(supabase, companyId)
    entitlementState = entitlements.entitlementState
    coverage = entitlements.coverage
    // Paying = a real subscription. Includes 'trialing': checkout defers the
    // first charge to the product-trial end, so a Stripe-trialing subscription
    // means the card is already committed and the user should see the manage
    // view, not the upgrade pitch.
    isPaying = coverage?.kind === 'subscription'
    // The lapsed expiry keeps flowing so the sell view can say the trial ended.
    trialEndsAt = entitlements.trialEndsAt ?? entitlements.trialExpiredAt

    // Team entitlement (WL-10): only consulted when the company isn't paying
    // on its own subscription. Service client by necessity: end clients are
    // not members of the byrå team, so RLS hides the team and its grants
    // from the user's session.
    if (!isPaying) {
      const service = createServiceClient()
      // The byrå asked the company to start its own subscription
      // (lib/byra-billing): the plan is offered even while the byrå's test
      // still covers the company, its first charge waiting for the test's end.
      // Only where byrå billing is on, and never at the cost of the page: a
      // failed read shows the company as before.
      if (byraBillingConfigured()) {
        byraRequest = await readByraPayRequest(service, companyId).catch((err) => {
          log.warn('pay request read failed', err as Error, { companyId })
          return null
        })
      }
      teamAgreement = byraRequest ? null : await getTeamAgreement(service, companyId)
      if (!isDemo) {
        const own = await byraClientPrice(service, getStripe, companyId).catch((err) => {
          log.warn('byrå client price read failed', err as Error, { companyId })
          return 'unreadable' as const
        })
        byraPrice = own === 'list' ? null : own === 'unreadable' ? 'unknown' : { plan: own.plan, amountExVat: own.amountExVat }
      }
    } else {
      // The user's own client: company members read their company's
      // subscription row (the entitlement check above does the same).
      const { data: subscription } = await supabase
        .from('company_subscriptions')
        .select('plan, status, current_period_end, stripe_subscription_id')
        .eq('company_id', companyId)
        .maybeSingle()
      const plan = subscription?.plan
      subscriptionPlan = plan === 'monthly' || plan === 'yearly' ? plan : null
      const periodEnd = subscription?.current_period_end
      const subscriptionId = subscription?.stripe_subscription_id
      const status = subscription?.status
      if (!isDemo && typeof subscriptionId === 'string') {
        const live = await readSubscription(subscriptionId, companyId)
        subscriptionAmountExVat = live.amountExVat
        if (
          (status === 'trialing' || status === 'active') &&
          live.chargeDue === status &&
          typeof periodEnd === 'string' &&
          new Date(periodEnd).getTime() > Date.now()
        ) {
          if (status === 'trialing') firstChargeAt = periodEnd
          else renewsAt = periodEnd
        }
      }
    }
  }

  return NextResponse.json({
    isPaying,
    configured: isStripeConfigured(),
    trialEndsAt,
    isDemo,
    entitlementState,
    coverage,
    ...(teamAgreement ? { teamAgreement } : {}),
    ...(byraRequest ? { byraRequest } : {}),
    ...(byraPrice ? { byraClientPrice: byraPrice } : {}),
    ...(subscriptionPlan ? { subscriptionPlan } : {}),
    ...(firstChargeAt ? { firstChargeAt } : {}),
    ...(renewsAt ? { renewsAt } : {}),
    ...(subscriptionAmountExVat !== null ? { subscriptionAmountExVat } : {}),
  })
}
