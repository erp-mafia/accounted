import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { createServiceClient } from '@/lib/supabase/server'
import { getStripe, priceIdForPlan } from '@/lib/stripe/client'
import {
  NOTHING_ON_FILE,
  checkoutIdentityNotice,
  loadCompanyBillingIdentity,
  syncStripeCustomerIdentity,
  type SyncedBillingIdentity,
} from '@/lib/stripe/customer-identity'
import { payingCompanySubscription, readCompanyStripeRef } from '@/lib/stripe/company-subscription'
import { putPayerEmail, readPayerEmail } from '@/lib/stripe/payer-email'
import { guardSandbox, sandboxBlockedResponse } from '@/lib/sandbox/guard'
import { readByraPayRequest } from '@/lib/byra-billing/actions'
import { byraClientPrice } from '@/lib/byra-billing/client-price'
import { byraBillingConfigured } from '@/lib/byra-billing/config'
import { STRIPE_MIN_DEFER_MS } from '@/lib/byra-billing/defer'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { localeFromCookieHeader } from '@/i18n/config'
import { toError } from '@/lib/errors/to-error'

const CheckoutSchema = z.object({
  plan: z.enum(['monthly', 'yearly']).default('monthly'),
})

/**
 * Create a Stripe subscription Checkout Session and return its hosted URL.
 * The client redirects to it; provisioning happens via the webhook on
 * checkout.session.completed (never trust the success redirect for fulfilment).
 *
 * company_subscriptions is read/written via the service client on purpose:
 * the row is webhook-owned and not member-readable under RLS; every query
 * still filters by the membership-validated companyId.
 */
export const POST = withRouteContext('billing.checkout', async (request, ctx) => {
  const { user, supabase, companyId, log } = ctx

  // Demo accounts must never reach Stripe. An anonymous user has no real
  // identity to bill, and a sandbox company must never charge a token (same
  // doctrine as lib/sandbox/guard.ts: no real external side effects). Both
  // checks run before any Stripe call: this is the gap that let an anonymous
  // demo user create a live Stripe customer.
  if (user.is_anonymous) return sandboxBlockedResponse()
  const blocked = await guardSandbox(supabase, companyId)
  if (blocked) return blocked

  const validation = await validateBody(request, CheckoutSchema, {
    log,
    operation: 'billing.checkout',
  })
  if (!validation.success) return validation.response
  const { plan } = validation.data

  const service = createServiceClient()
  // A company inside a byrå pays the byrå price per company, whatever plan
  // was picked (lib/byra-billing/client-price.ts). A failed read throws (500).
  const byraPrice = await byraClientPrice(service, getStripe, companyId)
  if (byraPrice === 'unreadable') {
    log.warn('billing.checkout: refused, the byrå price could not be read')
    return NextResponse.json(
      {
        error: {
          code: 'PRICE_LOOKUP_FAILED',
          message: 'Kunde inte läsa priset. Försök igen om en stund.',
          message_en: 'Could not read the price. Try again shortly.',
        },
      },
      { status: 502 },
    )
  }
  const priceId = byraPrice === 'list' ? priceIdForPlan(plan) : byraPrice.priceId
  if (!priceId) {
    return NextResponse.json(
      {
        error: {
          code: 'STRIPE_NOT_CONFIGURED',
          message: 'Betalning är inte konfigurerad. Kontakta supporten.',
          message_en: 'Stripe price not configured.',
        },
      },
      { status: 500 },
    )
  }

  const stripe = getStripe()

  // Reuse the company's Stripe customer if we already created one, and read
  // the trial expiry for the deferred-first-charge decision below. Independent
  // reads, so one round-trip batch. A failed customer read throws (500): read
  // as "no customer" it would mint a second customer and skip the one-
  // subscription check below.
  const [existing, { data: trialGrant, error: trialGrantError }] = await Promise.all([
    readCompanyStripeRef(service, companyId),
    service
      .from('capability_grants')
      .select('expires_at')
      .eq('company_id', companyId)
      .eq('source', 'trial')
      .order('expires_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])

  // Fail closed on an uncertain trial state: proceeding on a lookup error
  // would silently charge immediately after the UI promised "0 kr idag".
  if (trialGrantError) {
    log.error('trial grant read failed', toError(trialGrantError))
    return NextResponse.json(
      {
        error: {
          code: 'TRIAL_LOOKUP_FAILED',
          message: 'Kunde inte läsa din provperiod. Försök igen om en stund.',
          message_en: 'Could not resolve the trial state. Try again shortly.',
        },
      },
      { status: 500 },
    )
  }

  // Defer the first charge to the end of an active trial. The company already
  // holds the paid capabilities free until then, so charging at checkout would
  // bill for days it already has; instead the subscription starts as
  // 'trialing' (which grants access via the webhook, see subscription-sync)
  // and the first charge lands when the product trial ends. Stripe Checkout
  // requires trial_end to be at least 48h in the future; closer than that, or
  // with no active trial, billing starts immediately.
  const trialExpiry = (trialGrant as { expires_at: string | null } | null)?.expires_at ?? null
  const trialExpiryMs = trialExpiry ? new Date(trialExpiry).getTime() : null
  // A byrå client its byrå asked to pay itself (lib/byra-billing) holds the
  // capabilities free until the byrå's test ends: the first charge waits for
  // that end the same way. Only where byrå billing is on; a failed read
  // throws (500), like the trial read.
  // Its date (deferredFirstCharge) already waits for Stripe's floor rather
  // than charge at once inside the test's last two days.
  const byraRequest = byraBillingConfigured() ? await readByraPayRequest(service, companyId) : null
  const byraChargeMs = byraRequest?.chargeFrom ? new Date(byraRequest.chargeFrom).getTime() : null
  const trialChargeMs = trialExpiryMs && trialExpiryMs - Date.now() > STRIPE_MIN_DEFER_MS ? trialExpiryMs : null
  const deferUntilMs = Math.max(trialChargeMs ?? 0, byraChargeMs ?? 0) || null
  const trialEnd = deferUntilMs ? Math.floor(deferUntilMs / 1000) : undefined

  // One subscription per company (crm#1373). Stripe lets a customer hold
  // any number, so a second checkout would start a second subscription that
  // charges alongside the first; the billing page hides the button for a
  // paying company, but only once the webhook has landed. A plan change is a
  // change of the one subscription, in the portal.
  if (existing) {
    const paying = await payingCompanySubscription(stripe, companyId, existing)
    if (paying) {
      log.info('billing.checkout: refused, the company already has a subscription', { subscriptionId: paying })
      return NextResponse.json(
        {
          error: {
            code: 'SUBSCRIPTION_EXISTS',
            message: 'Företaget har redan ett abonnemang. Byt plan under Hantera abonnemang.',
            message_en: 'The company already has a subscription. Change plan under Manage subscription.',
          },
        },
        { status: 409 },
      )
    }
  }

  const payerEmail = await readPayerEmail(supabase, user)
  let customerId = existing?.customerId ?? null
  const justCreated = !customerId
  if (customerId) {
    await putPayerEmail(stripe, customerId, payerEmail)
  } else {
    const customer = await stripe.customers.create({
      email: payerEmail ?? undefined,
      metadata: { company_id: companyId },
    })
    customerId = customer.id
    await service
      .from('company_subscriptions')
      .upsert({ company_id: companyId, stripe_customer_id: customerId }, { onConflict: 'company_id' })
  }

  // Checkout in the language the app is shown in (sv and en are both Stripe
  // locales); left out, Stripe picks the browser's language.
  const locale = localeFromCookieHeader(request.headers.get('cookie'))

  // The user is logged in to a company we already know (PH 191): put its
  // legal name, address, org number and VAT number on the Stripe customer so
  // Checkout does not ask for them again and every invoice and receipt
  // carries them. Best effort: on any failure Checkout opens as before and
  // collects the details itself, so a prefill problem never blocks payment.
  let synced: SyncedBillingIdentity = NOTHING_ON_FILE
  // A prefilled identity is invisible in Checkout (no tax ID form, no
  // business name field), so the page says what the invoice will carry.
  let identityNotice: string | null = null
  try {
    const identity = await loadCompanyBillingIdentity(supabase, companyId)
    synced = await syncStripeCustomerIdentity(stripe, customerId, identity, { justCreated })
    identityNotice = checkoutIdentityNotice(identity, synced, locale)
  } catch (err) {
    log.warn('billing.checkout: prefilling the Stripe customer failed, Checkout collects the details', {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // Return the user to the host they started on. Sessions are per domain, so
  // sending a white-label user back to the canonical app would land them on a
  // foreign-branded login with no session. The origin is resolved against the
  // brands table; an unknown or spoofed host falls back to the
  // canonical app URL. The paths stay fixed: never accept a caller-supplied
  // return URL here.
  const appOrigin = await resolveRequestAppOrigin(request)
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    line_items: [{ price: priceId, quantity: 1 }],
    // Swedish VAT: the Price is net (tax_behavior=exclusive in Stripe), so Stripe
    // Tax adds 25% moms for SE customers and applies reverse charge for EU-B2B with
    // a valid VAT number. automatic_tax carries onto the created subscription, so
    // renewals (and the first charge after a deferred trial) stay taxed. The rate
    // can only compute with a customer address, and a compliant momsfaktura needs
    // it too.
    automatic_tax: { enabled: true },
    // What the customer already holds is not asked again. With the company's
    // address on file, Stripe Tax uses it and Checkout asks only for what the
    // card needs ('auto'); 'never' keeps a partial card address from replacing
    // it. With a tax ID on file Stripe hides tax ID collection anyway, so it is
    // left off and the company name is kept rather than replaced by the
    // cardholder's. Otherwise Checkout collects both, as before, and
    // customer_update persists them onto the customer for future invoices.
    ...(synced.taxIdOnFile ? {} : { tax_id_collection: { enabled: true } }),
    billing_address_collection: synced.addressOnFile ? 'auto' : 'required',
    customer_update: {
      name: synced.taxIdOnFile && synced.nameOnFile ? 'never' : 'auto',
      address: synced.addressOnFile ? 'never' : 'auto',
    },
    client_reference_id: companyId,
    metadata: { company_id: companyId },
    subscription_data: {
      metadata: { company_id: companyId },
      ...(trialEnd ? { trial_end: trialEnd } : {}),
    },
    ...(identityNotice ? { custom_text: { submit: { message: identityNotice } } } : {}),
    allow_promotion_codes: true,
    locale,
    success_url: `${appOrigin}/settings/billing?success=1`,
    cancel_url: `${appOrigin}/settings/billing?canceled=1`,
  })

  return NextResponse.json({ url: session.url })
})
