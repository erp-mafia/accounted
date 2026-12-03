import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { byraCompanyPriceId } from '@/lib/byra-billing/config'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isUuid } from '@/lib/invariants/uuid'
import { createLogger } from '@/lib/logger'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { endPaidGrants, paidGrantExpiry, statusGrantsAccess, throwOnWriteError, writePaidGrants } from './paid-grants'
import { idOf, periodEndOf } from './subscription-items'

const log = createLogger('stripe/team-subscription')

/**
 * A byrå's own subscription for its client companies: one per byrå team, on
 * the team's own Stripe customer, one item on the byrå price
 * (STRIPE_PRICE_BYRA_COMPANY) whose quantity is the number of client
 * companies the byrå pays for (byra_company_payers, payer 'byra').
 *
 * The subscription is told from a company's by its metadata team_id; no
 * company id is ever put on it, so the company sync (subscription-sync.ts)
 * can never read it as a company's. team_subscriptions mirrors it, and every
 * company the byrå pays for holds the paid capabilities as source 'byra'
 * grants, written here from the subscription's state like the company sync
 * writes source 'stripe' ones.
 *
 * The quantity follows the companies: each change sets it to their number,
 * and so does every event of the subscription, so two changes at once settle
 * on the right count with the next event.
 */

/** Statuses after which the subscription never charges again: the byrå's choice of companies goes with it. */
const ENDED_STATUSES = new Set(['canceled', 'incomplete_expired'])

export interface TeamSubscriptionRow {
  team_id: string
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
  status: string | null
  current_period_end: string | null
  quantity: number | null
}

const MIRROR_COLUMNS = 'team_id, stripe_customer_id, stripe_subscription_id, status, current_period_end, quantity'

/** The team's mirror row, or null when it never had a customer. Throws on a failed read. */
export async function readTeamSubscription(db: SupabaseClient, teamId: string): Promise<TeamSubscriptionRow | null> {
  const { data, error } = await db.from('team_subscriptions').select(MIRROR_COLUMNS).eq('team_id', teamId).maybeSingle()
  if (error) throw new Error(`team_subscriptions read failed: ${error.message}`)
  return (data as TeamSubscriptionRow | null) ?? null
}

export function isTeamSubscription(sub: Stripe.Subscription): boolean {
  return Boolean(sub.metadata?.team_id)
}

export function isTeamCheckout(session: Stripe.Checkout.Session): boolean {
  return Boolean(session.metadata?.team_id)
}

/** The item on the byrå price, by its price id; the only item when the env price is not set. */
export function byraItemOf(sub: Stripe.Subscription): Stripe.SubscriptionItem | null {
  const items = sub.items?.data ?? []
  const priceId = byraCompanyPriceId()
  if (priceId) return items.find((item) => idOf(item.price as Stripe.Price | string | undefined) === priceId) ?? null
  return items.length === 1 ? items[0]! : null
}

/** When the subscription's current period ends (trialing: the first charge), as ISO. */
export function teamPeriodEnd(sub: Stripe.Subscription): string | null {
  const unix = periodEndOf(sub, byraItemOf(sub))
  return unix ? new Date(unix * 1000).toISOString() : null
}

/**
 * The client companies the byrå pays for that are still its clients: a row
 * whose company left the team or was deleted counts no more. Throws on a
 * failed read.
 */
export async function byraPaidCompanyIds(db: SupabaseClient, teamId: string): Promise<string[]> {
  const { data, error } = await db.from('byra_company_payers').select('company_id').eq('team_id', teamId).eq('payer', 'byra')
  if (error) throw new Error(`byra_company_payers read failed: ${error.message}`)
  const chosen = ((data ?? []) as Array<{ company_id: string }>).map((row) => row.company_id)
  const paid: string[] = []
  for (const ids of chunk(chosen, ID_READ_CHUNK)) {
    const { data: companies, error: companiesError } = await db
      .from('companies')
      .select('id')
      .in('id', ids)
      .eq('team_id', teamId)
      .is('archived_at', null)
    if (companiesError) throw new Error(`companies read failed: ${companiesError.message}`)
    paid.push(...((companies ?? []) as Array<{ id: string }>).map((row) => row.id))
  }
  return paid.sort()
}

/** Ends a subscription at once, prorated and invoiced now, so what it charged for the rest of the period is credited to the byrå. */
function endCredited(stripe: Stripe, subscriptionId: string): Promise<Stripe.Subscription> {
  return stripe.subscriptions.cancel(subscriptionId, { prorate: true, invoice_now: true })
}

/**
 * Sets the subscription's quantity to the number of companies the byrå pays
 * for, prorated: a company added mid-period is charged for the rest of it on
 * the next invoice, one stopped is credited. Returns the subscription as
 * Stripe holds it afterwards. Throws on a Stripe error.
 *
 * With no company left, Stripe documents no quantity of 0, so none is set.
 * `endWhenEmpty` (the byrå stopped its last company) ends the subscription,
 * credited (endCredited), and the next company opens a new checkout. Without
 * it the quantity is left as it is: a webhook event can come before the
 * checkout completion that adds the first company, and must not end the
 * subscription the byrå has just paid for.
 */
export async function syncTeamQuantity(
  db: SupabaseClient,
  stripe: Stripe,
  teamId: string,
  sub: Stripe.Subscription,
  options: { endWhenEmpty?: boolean } = {},
): Promise<Stripe.Subscription> {
  if (ENDED_STATUSES.has(sub.status)) return sub
  const item = byraItemOf(sub)
  if (!item) {
    log.warn('byrå subscription has no item on the byrå price: quantity left as it is', { teamId, subscriptionId: sub.id })
    return sub
  }
  const count = (await byraPaidCompanyIds(db, teamId)).length
  if (count === 0) return options.endWhenEmpty ? endCredited(stripe, sub.id) : sub
  if (item.quantity === count) return sub
  return stripe.subscriptions.update(sub.id, {
    items: [{ id: item.id, quantity: count }],
    proration_behavior: 'create_prorations',
  })
}

/** The companies that may hold this byrå's grants: its clients now, and any company it chose for before. */
async function grantCandidates(db: SupabaseClient, teamId: string): Promise<string[]> {
  const [clients, chosen] = await Promise.all([
    db.from('companies').select('id').eq('team_id', teamId),
    db.from('byra_company_payers').select('company_id').eq('team_id', teamId),
  ])
  if (clients.error) throw new Error(`companies read failed: ${clients.error.message}`)
  if (chosen.error) throw new Error(`byra_company_payers read failed: ${chosen.error.message}`)
  return [
    ...new Set([
      ...((clients.data ?? []) as Array<{ id: string }>).map((row) => row.id),
      ...((chosen.data ?? []) as Array<{ company_id: string }>).map((row) => row.company_id),
    ]),
  ]
}

/**
 * Of `companyIds`, those holding live grants of source 'byra'. The ended
 * multi_user row a company keeps (endPaidGrants) is left out. Fifty companies
 * a read keeps the rows under the 1000 PostgREST answers with.
 */
async function holdingByraGrants(db: SupabaseClient, companyIds: readonly string[]): Promise<string[]> {
  const holding = new Set<string>()
  for (const ids of chunk([...companyIds], 50)) {
    const { data, error } = await db
      .from('capability_grants')
      .select('company_id')
      .in('company_id', ids)
      .eq('source', 'byra')
      .neq('capability_key', CAPABILITY.multi_user)
    if (error) throw new Error(`capability_grants read failed: ${error.message}`)
    for (const row of (data ?? []) as Array<{ company_id: string }>) holding.add(row.company_id)
  }
  return [...holding]
}

/**
 * Mirror the byrå's subscription and set every client company's grants from
 * it: the companies the byrå pays for hold the paid capabilities while the
 * subscription grants access (active, trialing, past_due), and no other
 * company keeps a byrå grant. An ended subscription takes the byrå's choice
 * with it, so the client list offers the companies again. Idempotent; throws
 * on the first failed write, and a webhook delivery then runs it again.
 */
export async function applyTeamSubscription(db: SupabaseClient, teamId: string, sub: Stripe.Subscription): Promise<void> {
  const item = byraItemOf(sub)
  const currentPeriodEnd = teamPeriodEnd(sub)
  throwOnWriteError(
    'team_subscriptions',
    await db.from('team_subscriptions').upsert(
      {
        team_id: teamId,
        stripe_customer_id: idOf(sub.customer as Stripe.Customer | string) ?? null,
        stripe_subscription_id: sub.id,
        status: sub.status,
        current_period_end: currentPeriodEnd,
        quantity: typeof item?.quantity === 'number' ? item.quantity : null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'team_id' },
    ),
  )

  if (ENDED_STATUSES.has(sub.status)) {
    throwOnWriteError(
      'byra_company_payers',
      await db.from('byra_company_payers').delete().eq('team_id', teamId).eq('payer', 'byra'),
    )
  }

  const granted = statusGrantsAccess(sub.status) ? await byraPaidCompanyIds(db, teamId) : []
  await writePaidGrants(db, granted, 'byra', paidGrantExpiry(currentPeriodEnd))

  const keep = new Set(granted)
  const stale = (await holdingByraGrants(db, await grantCandidates(db, teamId))).filter((id) => !keep.has(id))
  for (const companyId of stale) await endPaidGrants(db, companyId, 'byra')
}

/**
 * The team a subscription event is for: the mirror row that holds the
 * subscription, else its metadata when that names a team that exists (an
 * event that outruns the row the checkout completion writes).
 */
async function teamIdForSubscription(db: SupabaseClient, sub: Stripe.Subscription): Promise<string | null> {
  const { data, error } = await db.from('team_subscriptions').select('team_id').eq('stripe_subscription_id', sub.id).maybeSingle()
  if (error) throw new Error(`team_subscriptions lookup failed: ${error.message}`)
  const mirrored = (data as { team_id: string } | null)?.team_id
  if (mirrored) return mirrored
  const named = sub.metadata?.team_id
  if (!named || !isUuid(named)) return null
  const { data: team, error: teamError } = await db.from('teams').select('id').eq('id', named).maybeSingle()
  if (teamError) throw new Error(`teams lookup failed: ${teamError.message}`)
  return team ? named : null
}

/**
 * The subscription the team already has when it is another one than `sub`
 * and it grants access: a second checkout completed beside it (two tabs, two
 * admins), or `sub` is an old one whose event comes late. Asked of Stripe,
 * not the mirror, so a mirror that missed a cancellation never keeps a new
 * subscription out. Null when `sub` is, or may become, the team's own.
 */
async function otherLiveSubscription(
  db: SupabaseClient,
  stripe: Stripe,
  teamId: string,
  sub: Stripe.Subscription,
): Promise<Stripe.Subscription | null> {
  const otherId = (await readTeamSubscription(db, teamId))?.stripe_subscription_id
  if (!otherId || otherId === sub.id) return null
  try {
    const other = await stripe.subscriptions.retrieve(otherId)
    return statusGrantsAccess(other.status) ? other : null
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'resource_missing') return null
    throw err
  }
}

/**
 * customer.subscription.created/updated/deleted of a byrå's subscription, as
 * Stripe holds it now. A byrå has one subscription: one beside the one it has
 * ends at once, credited, and the event of an old one changes nothing.
 */
export async function handleTeamSubscriptionEvent(db: SupabaseClient, stripe: Stripe, sub: Stripe.Subscription): Promise<void> {
  const teamId = await teamIdForSubscription(db, sub)
  if (!teamId) {
    log.warn('byrå subscription event for no known team', { subscriptionId: sub.id })
    return
  }
  if (await otherLiveSubscription(db, stripe, teamId, sub)) {
    if (statusGrantsAccess(sub.status)) {
      log.warn('a second byrå subscription beside the one it has: ended, credited', { teamId, subscriptionId: sub.id })
      await endCredited(stripe, sub.id)
    }
    return
  }
  const settled = statusGrantsAccess(sub.status) ? await syncTeamQuantity(db, stripe, teamId, sub) : sub
  await applyTeamSubscription(db, teamId, settled)
}

/**
 * checkout.session.completed of a byrå's checkout: the client company the
 * checkout was opened for (metadata activate_company_id) joins the companies
 * the byrå pays for, when it is still the byrå's client, and the state
 * follows the subscription. When the byrå already had a subscription (a
 * second checkout, from another tab or admin) the company joins that one and
 * the new subscription ends, credited, so the byrå never pays twice.
 */
export async function handleTeamCheckoutCompleted(
  db: SupabaseClient,
  stripe: Stripe,
  session: Stripe.Checkout.Session,
): Promise<void> {
  const teamId = session.metadata?.team_id
  if (!teamId || !isUuid(teamId) || !session.subscription) return
  const sub = await stripe.subscriptions.retrieve(idOf(session.subscription as Stripe.Subscription | string)!)

  const companyId = session.metadata?.activate_company_id
  if (companyId && isUuid(companyId)) {
    const { data: company, error } = await db
      .from('companies')
      .select('id')
      .eq('id', companyId)
      .eq('team_id', teamId)
      .is('archived_at', null)
      .maybeSingle()
    if (error) throw new Error(`companies read failed: ${error.message}`)
    if (company) {
      const chosenBy = session.metadata?.chosen_by
      throwOnWriteError(
        'byra_company_payers',
        await db.from('byra_company_payers').upsert(
          {
            company_id: companyId,
            team_id: teamId,
            payer: 'byra',
            chosen_by: chosenBy && isUuid(chosenBy) ? chosenBy : null,
            chosen_at: new Date().toISOString(),
            requested_at: null,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'company_id' },
        ),
      )
    }
  }

  const other = await otherLiveSubscription(db, stripe, teamId, sub)
  if (other) {
    if (statusGrantsAccess(sub.status)) {
      log.warn('a second byrå checkout beside the subscription it has: the company joins that one', { teamId, subscriptionId: sub.id })
      await endCredited(stripe, sub.id)
    }
    await applyTeamSubscription(db, teamId, await syncTeamQuantity(db, stripe, teamId, other))
    return
  }

  await moveCardToCustomer(stripe, sub)
  const settled = statusGrantsAccess(sub.status) ? await syncTeamQuantity(db, stripe, teamId, sub) : sub
  await applyTeamSubscription(db, teamId, settled)
}

/**
 * Checkout keeps the card on the subscription, and a card the byrå changes in
 * the portal (Byt kort) becomes the customer's default only: the
 * subscription's own card would go on being charged. So the card moves to
 * the customer and leaves the subscription, which then charges the
 * customer's default, whatever card the byrå changes to later. Safe to run
 * again: an event delivered twice finds it moved.
 */
export async function moveCardToCustomer(stripe: Stripe, sub: Stripe.Subscription): Promise<void> {
  const card = idOf(sub.default_payment_method as Stripe.PaymentMethod | string | null)
  const customerId = idOf(sub.customer as Stripe.Customer | string)
  if (!card || !customerId) return
  try {
    await stripe.customers.update(customerId, { invoice_settings: { default_payment_method: card } })
    // An empty value clears the subscription's own card; with none, Stripe
    // charges the customer's default.
    await stripe.subscriptions.update(sub.id, { default_payment_method: '' })
  } catch (err) {
    // The subscription keeps charging the card it has, which the Betalning
    // page then shows; only a later card change would not reach it. Never a
    // reason to refuse the byrå's first company, so the event goes on.
    log.error('moving the byrå card to its customer failed', err as Error, { subscriptionId: sub.id })
  }
}
