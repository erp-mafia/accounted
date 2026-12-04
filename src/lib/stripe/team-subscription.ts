import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { byraCompanyPriceId } from '@/lib/byra-billing/config'
import { isUuid } from '@/lib/invariants/uuid'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { endPaidGrants, paidGrantExpiry, statusGrantsAccess, throwOnWriteError, writePaidGrants } from './paid-grants'
import { idOf, periodEndOf } from './subscription-items'

const log = createLogger('stripe/team-subscription')

/**
 * A byrå's own subscription for its client companies: one per byrå team, on
 * the team's own Stripe customer, one item on the byrå price
 * (STRIPE_PRICE_BYRA_COMPANY when it was made) whose quantity is the number
 * of client companies the byrå pays for (byra_company_payers, payer 'byra').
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

/**
 * Statuses in which a subscription is still the byrå's, whether or not it
 * grants access now: a second subscription beside one of these is a
 * duplicate. An incomplete one (a first payment that never went through) is
 * not: a new checkout replaces it.
 */
function holdsTheByra(status: string): boolean {
  return statusGrantsAccess(status) || status === 'unpaid' || status === 'paused'
}

export interface TeamSubscriptionRow {
  team_id: string
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
  stripe_price_id: string | null
  status: string | null
  current_period_end: string | null
  quantity: number | null
}

const MIRROR_COLUMNS = 'team_id, stripe_customer_id, stripe_subscription_id, stripe_price_id, status, current_period_end, quantity'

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

/**
 * The byrå item of the subscription. The checkout makes the subscription
 * with that one item, so a single item is it, whatever its price: a byrå
 * keeps the price it subscribed on when the byrå price changes. With several
 * items (one added in the Stripe Dashboard) the one on the byrå price.
 */
export function byraItemOf(sub: Stripe.Subscription): Stripe.SubscriptionItem | null {
  const items = sub.items?.data ?? []
  if (items.length === 1) return items[0]!
  const priceId = byraCompanyPriceId()
  return (priceId && items.find((item) => idOf(item.price as Stripe.Price | string | undefined) === priceId)) || null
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
  let chosen: Array<{ company_id: string }>
  try {
    chosen = await fetchAllRows<{ company_id: string }>(({ from, to }) =>
      db.from('byra_company_payers').select('company_id').eq('team_id', teamId).eq('payer', 'byra').order('company_id').range(from, to),
    )
  } catch (err) {
    throw new Error(`byra_company_payers read failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  const paid: string[] = []
  for (const ids of chunk(chosen.map((row) => row.company_id), ID_READ_CHUNK)) {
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

/** The subscription metadata naming the company a checkout was for, until its completion has added it. */
export const FIRST_COMPANY_KEY = 'activate_company_id'

/**
 * Whether the company the subscription was bought for is still on its way.
 * The checkout names it on the subscription (FIRST_COMPANY_KEY), and the
 * completion takes the name off once it has handled it, so the name stands
 * exactly while the completion is still to come. Stripe may deliver that
 * late and out of order, so this is read from the data, never from the time.
 * A company that has left the byrå, been deleted, or started to pay itself
 * is on its way no more.
 */
async function firstCompanyPending(db: SupabaseClient, teamId: string, sub: Stripe.Subscription): Promise<boolean> {
  const companyId = sub.metadata?.[FIRST_COMPANY_KEY]
  if (!companyId || !isUuid(companyId)) return false
  const [company, own] = await Promise.all([
    db.from('companies').select('id').eq('id', companyId).eq('team_id', teamId).is('archived_at', null).maybeSingle(),
    db.from('company_subscriptions').select('status').eq('company_id', companyId).maybeSingle(),
  ])
  if (company.error) throw new Error(`companies read failed: ${company.error.message}`)
  if (own.error) throw new Error(`company_subscriptions read failed: ${own.error.message}`)
  return company.data !== null && !statusGrantsAccess((own.data as { status: string | null } | null)?.status)
}

/**
 * Sets the subscription's quantity to the number of companies the byrå pays
 * for, prorated: a company added mid-period is charged for the rest of it on
 * the next invoice, one stopped is credited. Returns the subscription as
 * Stripe holds it afterwards. Throws on a Stripe error.
 *
 * With no company left, Stripe documents no quantity of 0, so none is set:
 * the subscription ends, credited (endCredited), and the next company opens
 * a new checkout. It ends when the byrå stopped its last company
 * (`endWhenEmpty`), and on any event unless its first company is still on
 * its way (firstCompanyPending), so one left without companies (its last
 * company deleted outside the app, moved out of the byrå by hand) charges no
 * further period, while one whose checkout completion Stripe has not yet
 * delivered is kept for it.
 *
 * `strict` (the byrå's own change): a subscription without a byrå item
 * refuses, so no company is given access the subscription would not charge
 * for. A webhook event only logs it.
 */
export async function syncTeamQuantity(
  db: SupabaseClient,
  stripe: Stripe,
  teamId: string,
  sub: Stripe.Subscription,
  options: { endWhenEmpty?: boolean; strict?: boolean } = {},
): Promise<Stripe.Subscription> {
  if (ENDED_STATUSES.has(sub.status)) return sub
  const item = byraItemOf(sub)
  if (!item) {
    if (options.strict) throw new Error(`byrå subscription ${sub.id} has no byrå item: no company is added to it`)
    log.warn('byrå subscription has no byrå item: quantity left as it is', { teamId, subscriptionId: sub.id })
    return sub
  }
  const count = (await byraPaidCompanyIds(db, teamId)).length
  if (count === 0) {
    if (!options.endWhenEmpty && (await firstCompanyPending(db, teamId, sub))) return sub
    log.info('byrå subscription without companies: ended, credited', { teamId, subscriptionId: sub.id })
    return endCredited(stripe, sub.id)
  }
  if (item.quantity === count) return sub
  return stripe.subscriptions.update(sub.id, {
    items: [{ id: item.id, quantity: count }],
    proration_behavior: 'create_prorations',
  })
}

/** The companies that may hold this byrå's grants: its clients now, and any company it chose for before. */
async function grantCandidates(db: SupabaseClient, teamId: string): Promise<string[]> {
  try {
    const [clients, chosen] = await Promise.all([
      fetchAllRows<{ id: string }>(({ from, to }) =>
        db.from('companies').select('id').eq('team_id', teamId).order('id').range(from, to),
      ),
      fetchAllRows<{ company_id: string }>(({ from, to }) =>
        db.from('byra_company_payers').select('company_id').eq('team_id', teamId).order('company_id').range(from, to),
      ),
    ])
    return [...new Set([...clients.map((row) => row.id), ...chosen.map((row) => row.company_id)])]
  } catch (err) {
    throw new Error(`grant candidates read failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Of `companyIds`, those holding live grants of source 'byra', the seat
 * (multi_user) included: one left live by an end that failed halfway is
 * found again. The seat endPaidGrants expired is not live, so it is not.
 * Fifty companies a read keeps the rows under the 1000 PostgREST answers
 * with.
 */
async function holdingByraGrants(db: SupabaseClient, companyIds: readonly string[]): Promise<string[]> {
  const holding = new Set<string>()
  const now = new Date().toISOString()
  for (const ids of chunk([...companyIds], 50)) {
    const { data, error } = await db
      .from('capability_grants')
      .select('company_id')
      .in('company_id', ids)
      .eq('source', 'byra')
      .or(`expires_at.is.null,expires_at.gt.${now}`)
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
        stripe_price_id: idOf(item?.price as Stripe.Price | string | undefined) ?? null,
        status: sub.status,
        current_period_end: currentPeriodEnd,
        quantity: typeof item?.quantity === 'number' ? item.quantity : null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'team_id' },
    ),
  )

  const granted = statusGrantsAccess(sub.status) ? await byraPaidCompanyIds(db, teamId) : []
  await writePaidGrants(db, granted, 'byra', paidGrantExpiry(currentPeriodEnd))

  // Every grant ends before an ended subscription takes the choice away: a
  // former client is found only through its row, so a retry after a failed
  // end must still find that row.
  const keep = new Set(granted)
  const stale = (await holdingByraGrants(db, await grantCandidates(db, teamId))).filter((id) => !keep.has(id))
  for (const companyId of stale) await endPaidGrants(db, companyId, 'byra')

  if (ENDED_STATUSES.has(sub.status)) {
    throwOnWriteError(
      'byra_company_payers',
      await db.from('byra_company_payers').delete().eq('team_id', teamId).eq('payer', 'byra'),
    )
  }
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
 * The subscription the mirror holds for the team when it is another one than
 * `sub` and still the byrå's (holdsTheByra), as Stripe holds it: a mirror
 * that missed a cancellation never keeps a new subscription out. Null when
 * `sub` is, or may become, the team's own.
 */
async function mirroredOther(
  db: SupabaseClient,
  stripe: Stripe,
  teamId: string,
  sub: Stripe.Subscription,
): Promise<Stripe.Subscription | null> {
  const otherId = (await readTeamSubscription(db, teamId))?.stripe_subscription_id
  if (!otherId || otherId === sub.id) return null
  try {
    const other = await stripe.subscriptions.retrieve(otherId)
    return holdsTheByra(other.status) ? other : null
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'resource_missing') return null
    throw err
  }
}

/**
 * customer.subscription.created/updated/deleted of a byrå's subscription, as
 * Stripe holds it now. A byrå has one subscription:
 *  - the end of a subscription the mirror does not hold (an old one, a
 *    duplicate) changes nothing;
 *  - a live one beside the one the byrå has ends at once, credited;
 *  - otherwise this one is the byrå's: its quantity follows the companies,
 *    its card the customer's, and its state the grants.
 */
export async function handleTeamSubscriptionEvent(db: SupabaseClient, stripe: Stripe, sub: Stripe.Subscription): Promise<void> {
  const teamId = await teamIdForSubscription(db, sub)
  if (!teamId) {
    log.warn('byrå subscription event for no known team', { subscriptionId: sub.id })
    return
  }
  const mirroredId = (await readTeamSubscription(db, teamId))?.stripe_subscription_id
  if (mirroredId && mirroredId !== sub.id && ENDED_STATUSES.has(sub.status)) return
  if (await mirroredOther(db, stripe, teamId, sub)) {
    if (statusGrantsAccess(sub.status)) {
      log.warn('a second byrå subscription beside the one it has: ended, credited', { teamId, subscriptionId: sub.id })
      await endCredited(stripe, sub.id)
    }
    return
  }
  // Every event tries again a card move that failed before.
  if (!ENDED_STATUSES.has(sub.status)) await moveCardToCustomer(stripe, sub)
  const settled = statusGrantsAccess(sub.status) ? await syncTeamQuantity(db, stripe, teamId, sub) : sub
  await applyTeamSubscription(db, teamId, settled)
}

/**
 * Ends every live subscription of the byrå's customer but the oldest: two
 * checkouts completed at the same moment both pass the mirror check before
 * either writes it, and each completion sweeps the same way, so the byrå
 * keeps one whichever finishes first. The mirror names the kept one before
 * any other ends, so the others' end events change nothing (they are not the
 * mirror's). Returns the one kept, or null when the customer has none live.
 */
async function sweepDuplicates(
  db: SupabaseClient,
  stripe: Stripe,
  teamId: string,
  customerId: string,
): Promise<Stripe.Subscription | null> {
  const live: Stripe.Subscription[] = []
  for await (const s of stripe.subscriptions.list({ customer: customerId, limit: 100 })) {
    if (s.metadata?.team_id === teamId && holdsTheByra(s.status)) live.push(s)
  }
  live.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))
  if (live.length > 1) await applyTeamSubscription(db, teamId, live[0]!)
  for (const duplicate of live.slice(1)) {
    log.warn('a second byrå subscription beside the oldest: ended, credited', { teamId, subscriptionId: duplicate.id })
    try {
      await endCredited(stripe, duplicate.id)
    } catch (err) {
      // Already ended by the other completion's sweep: nothing left to end.
      if ((err as { code?: string } | null)?.code !== 'resource_missing') throw err
    }
  }
  return live[0] ?? null
}

/**
 * checkout.session.completed of a byrå's checkout: the client company the
 * checkout was opened for (metadata activate_company_id) joins the companies
 * the byrå pays for, when it is still the byrå's client, and the state
 * follows the subscription. When the byrå already had a subscription (a
 * second checkout, from another tab or admin) the company joins the oldest
 * and the others end, credited, so the byrå never pays twice.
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
    // A company that started its own subscription while the card was
    // entered pays for itself: the byrå does not pay for it too.
    const { data: own, error: ownError } = await db.from('company_subscriptions').select('status').eq('company_id', companyId).maybeSingle()
    if (ownError) throw new Error(`company_subscriptions read failed: ${ownError.message}`)
    if (company && !statusGrantsAccess((own as { status: string | null } | null)?.status)) {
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

  // Handled: the company is on its way no more (firstCompanyPending). Thrown
  // on failure, so Stripe delivers the completion again and every step after
  // runs again, as the steps before already allow.
  if (sub.metadata?.[FIRST_COMPANY_KEY]) {
    await stripe.subscriptions.update(sub.id, { metadata: { [FIRST_COMPANY_KEY]: '' } }).catch(async (err) => {
      // Ended meanwhile (a sweep beside it): the name keeps nothing alive
      // there, since an ended subscription is never kept (syncTeamQuantity).
      const now = await stripe.subscriptions.retrieve(sub.id)
      if (!ENDED_STATUSES.has(now.status)) throw err
    })
  }

  // The card entered at this checkout is the byrå's newest: it becomes the
  // customer's default, over a card an ended subscription left there.
  await moveCardToCustomer(stripe, sub, { newest: true })
  const customerId = idOf(sub.customer as Stripe.Customer | string)
  // Read again when nothing live is listed: the copy fetched above may
  // predate an end since, and must not be applied as live.
  const kept = (customerId && (await sweepDuplicates(db, stripe, teamId, customerId))) || (await stripe.subscriptions.retrieve(sub.id))
  if (kept.id !== sub.id) await moveCardToCustomer(stripe, kept)
  // The completion is when the first company joins: a subscription still
  // without one (the company left the byrå or started to pay itself while
  // the card was entered) has nothing to pay for and ends, credited.
  const settled = statusGrantsAccess(kept.status) ? await syncTeamQuantity(db, stripe, teamId, kept, { endWhenEmpty: true }) : kept
  await applyTeamSubscription(db, teamId, settled)
}

/**
 * Checkout keeps the card on the subscription, and a card the byrå changes in
 * the portal (Byt kort) becomes the customer's default only: the
 * subscription's own card would go on being charged. So the subscription's
 * card leaves it, and the subscription then charges the customer's default,
 * whatever card the byrå changes to later.
 *
 * The card the byrå entered last becomes the default: at a checkout's
 * completion that is its card (`newest`); on every event after (a move that
 * failed, or an event Stripe delivered before the completion), whichever of
 * the subscription's card and the customer's default was made later, a card
 * changed in the portal against one an ended subscription left. A move
 * already made finds nothing to move.
 */
export async function moveCardToCustomer(stripe: Stripe, sub: Stripe.Subscription, options: { newest?: boolean } = {}): Promise<void> {
  const card = idOf(sub.default_payment_method as Stripe.PaymentMethod | string | null)
  const customerId = idOf(sub.customer as Stripe.Customer | string)
  if (!card || !customerId) return
  try {
    const customer = await stripe.customers.retrieve(customerId, { expand: ['invoice_settings.default_payment_method'] })
    const customerDefault =
      'deleted' in customer && customer.deleted
        ? null
        : ((customer as Stripe.Customer).invoice_settings?.default_payment_method as Stripe.PaymentMethod | string | null)
    const customerCard = idOf(customerDefault)
    let makeDefault = customerCard !== card && (options.newest || !customerCard)
    if (!makeDefault && customerCard && customerCard !== card) {
      const created = async (method: Stripe.PaymentMethod | string): Promise<number> =>
        typeof method === 'string' ? (await stripe.paymentMethods.retrieve(method)).created : method.created
      makeDefault = (await created(sub.default_payment_method as Stripe.PaymentMethod | string)) > (await created(customerDefault!))
    }
    if (makeDefault) await stripe.customers.update(customerId, { invoice_settings: { default_payment_method: card } })
    // An empty value clears the subscription's own card; with none, Stripe
    // charges the customer's default.
    await stripe.subscriptions.update(sub.id, { default_payment_method: '' })
  } catch (err) {
    // The subscription keeps charging the card it has, which the Betalning
    // page then shows; the next event tries again. Never a reason to refuse
    // the byrå's company, so the event goes on.
    log.error('moving the byrå card to its customer failed', err as Error, { subscriptionId: sub.id })
  }
}
