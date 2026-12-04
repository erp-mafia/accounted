import type { SupabaseClient } from '@supabase/supabase-js'
import type Stripe from 'stripe'
import { createLogger, type Logger } from '@/lib/logger'
import { endPaidGrants, statusGrantsAccess, throwOnWriteError } from '@/lib/stripe/paid-grants'
import {
  FIRST_COMPANY_KEY,
  applyTeamSubscription,
  readTeamSubscription,
  syncTeamQuantity,
  type TeamSubscriptionRow,
} from '@/lib/stripe/team-subscription'
import { sendByraPayRequestMail } from '@/lib/email/send-byra-pay-request'
import type { ByraPayerChoice } from './access-state'
import { clientContactEmails } from './client-contacts'
import { byraCompanyPriceId } from './config'
import { deferredFirstCharge } from './defer'
import { readTeamLicence } from './load-access'

const log = createLogger('byra-billing/actions')

/**
 * What a byrå's owner or admin does with a client company's full access:
 * pay for it (activateByraPays), stop paying (stopByraPays) or ask the
 * company to start its own subscription (requestCompanyPays). The routes
 * under /api/clients/:companyId/access authorize the caller; everything here
 * runs on the service role and checks that the company is the team's client.
 */

/** A pause between two asks to the same company to pay, like the byrå's bank switch nudge. */
export const PAY_REQUEST_PAUSE_DAYS = 7


/** Statuses after which a subscription never charges again. */
const ENDED_STATUSES = new Set(['canceled', 'incomplete_expired'])

type PayerRow = {
  company_id: string
  team_id: string
  payer: ByraPayerChoice
  chosen_by: string | null
  chosen_at: string
  requested_at: string | null
  updated_at: string
}

type PayerWrite = Omit<PayerRow, 'updated_at'>

const PAYER_COLUMNS = 'company_id, team_id, payer, chosen_by, chosen_at, requested_at, updated_at'

/**
 * How long a manager's change may hold the byrå's subscription: past the
 * Stripe client's own 80 s timeout on each of the change's two calls, so a
 * slow answer never lets a second change in beside it. One that dies
 * holding it blocks the next for at most this long.
 */
const TEAM_LOCK_MS = 180_000

/**
 * Runs `change` while it alone holds the byrå's subscription
 * (team_subscriptions.locked_until), so two managers' changes never count
 * the companies past each other: a stop that ends the subscription cannot
 * cut off an activation it did not count. Answers 'busy' while another
 * change holds it. A byrå without a mirror row has no subscription to race
 * on, and runs the change as it is. The hold lapses on its own if a change
 * dies holding it.
 */
async function withTeamLock<T>(service: SupabaseClient, teamId: string, change: () => Promise<T>): Promise<T | 'busy'> {
  const until = new Date(Date.now() + TEAM_LOCK_MS).toISOString()
  const { data, error } = await service
    .from('team_subscriptions')
    .update({ locked_until: until })
    .eq('team_id', teamId)
    .or(`locked_until.is.null,locked_until.lt.${new Date().toISOString()}`)
    .select('team_id')
  if (error) throw new Error(`team_subscriptions lock failed: ${error.message}`)
  if (!data || data.length === 0) return (await readTeamSubscription(service, teamId)) ? 'busy' : change()
  try {
    return await change()
  } finally {
    const released = await service.from('team_subscriptions').update({ locked_until: null }).eq('team_id', teamId).eq('locked_until', until)
    // The hold lapses on its own in TEAM_LOCK_MS: a failed release only makes the next change wait.
    if (released.error) log.warn('byrå subscription lock not released', { teamId, error: released.error.message })
  }
}

async function isTeamClient(service: SupabaseClient, teamId: string, companyId: string): Promise<boolean> {
  const { data, error } = await service
    .from('companies')
    .select('id')
    .eq('id', companyId)
    .eq('team_id', teamId)
    .is('archived_at', null)
    .maybeSingle()
  if (error) throw new Error(`companies read failed: ${error.message}`)
  return data !== null
}

/**
 * The company's own subscription grants access (active, trialing, past_due):
 * it pays for itself, so the byrå neither pays for it nor asks it to pay.
 * The mirror can lag a checkout by the webhook's seconds; the byrå's page is
 * read again before it can act twice. Throws on a failed read.
 */
async function companyPaysItself(service: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await service.from('company_subscriptions').select('status').eq('company_id', companyId).maybeSingle()
  if (error) throw new Error(`company_subscriptions read failed: ${error.message}`)
  return statusGrantsAccess((data as { status: string | null } | null)?.status)
}

async function readPayer(service: SupabaseClient, companyId: string): Promise<PayerRow | null> {
  const { data, error } = await service.from('byra_company_payers').select(PAYER_COLUMNS).eq('company_id', companyId).maybeSingle()
  if (error) throw Object.assign(new Error(`byra_company_payers read failed: ${error.message}`), { code: error.code })
  return (data as PayerRow | null) ?? null
}

/** The table is not there (a deploy ahead of its migration): nothing can have been chosen yet. */
function tableMissing(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  return code === 'PGRST205' || code === '42P01'
}

/** Writes the byrå's choice for a company; answers the row's updated_at as stored, for restorePayer. Throws on a failed write. */
async function writePayer(service: SupabaseClient, row: PayerWrite): Promise<string> {
  const { data, error } = await service
    .from('byra_company_payers')
    .upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: 'company_id' })
    .select('updated_at')
    .single()
  if (error) throw new Error(`byra_company_payers write failed: ${error.message}`)
  return (data as { updated_at: string }).updated_at
}

/**
 * Puts the row back as it was before a change that did not go through
 * (removed when there was none), only while it is still the row that change
 * wrote: a newer choice made in between stays. Throws on a failed write.
 */
async function restorePayer(service: SupabaseClient, companyId: string, previous: PayerRow | null, writtenAt: string): Promise<void> {
  const result = previous
    ? await service
        .from('byra_company_payers')
        .update({ team_id: previous.team_id, payer: previous.payer, chosen_by: previous.chosen_by, chosen_at: previous.chosen_at, requested_at: previous.requested_at })
        .eq('company_id', companyId)
        .eq('updated_at', writtenAt)
    : await service.from('byra_company_payers').delete().eq('company_id', companyId).eq('updated_at', writtenAt)
  throwOnWriteError('byra_company_payers', result)
}

/**
 * The byrå's subscription that is not over, as Stripe holds it: the mirror's,
 * or one on the byrå's customer the mirror has not heard of yet (a checkout
 * completed a moment ago, ahead of its webhook). Null when there is none.
 */
async function liveTeamSubscription(
  stripe: Stripe,
  teamId: string,
  row: TeamSubscriptionRow | null,
): Promise<Stripe.Subscription | null> {
  if (row?.stripe_subscription_id) {
    try {
      const sub = await stripe.subscriptions.retrieve(row.stripe_subscription_id)
      if (!ENDED_STATUSES.has(sub.status)) return sub
    } catch (err) {
      if ((err as { code?: string } | null)?.code !== 'resource_missing') throw err
    }
  }
  if (!row?.stripe_customer_id) return null
  for await (const sub of stripe.subscriptions.list({ customer: row.stripe_customer_id, limit: 100 })) {
    if (sub.metadata?.team_id === teamId && !ENDED_STATUSES.has(sub.status)) return sub
  }
  return null
}

/**
 * The byrå's one Stripe customer. Made with a key and parameters that are the
 * team's alone, so two first activations at the same moment (two admins, two
 * tabs) get the same customer from Stripe and every checkout of the byrå
 * lands on it; the person's email is added after. The mirror keeps the first
 * customer written. Throws on a Stripe error or a failed write.
 */
async function claimByraCustomer(
  service: SupabaseClient,
  stripe: Stripe,
  input: { teamId: string; teamName: string; email: string | null },
): Promise<string> {
  // Only what never changes for the team goes into the keyed create: a
  // renamed byrå or another admin asks with the same parameters. A second
  // create sent while the first is still in flight is answered 409, and
  // asked once more.
  const create = () =>
    stripe.customers.create({ metadata: { team_id: input.teamId } }, { idempotencyKey: `byra-customer-${input.teamId}` })
  const customer = await create().catch(async (err) => {
    if ((err as { statusCode?: number } | null)?.statusCode !== 409) throw err
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return create()
  })
  const update: Stripe.CustomerUpdateParams = {
    ...(customer.name ? {} : { name: input.teamName }),
    ...(input.email && !customer.email ? { email: input.email } : {}),
  }
  if (Object.keys(update).length > 0) {
    // The name and where Stripe sends receipts until Checkout asks; a failure only leaves them to Checkout.
    await stripe.customers.update(customer.id, update).catch((err) => {
      log.warn('byrå customer name or email not set', { teamId: input.teamId, error: err instanceof Error ? err.message : String(err) })
    })
  }
  throwOnWriteError(
    'team_subscriptions',
    await service
      .from('team_subscriptions')
      .upsert({ team_id: input.teamId, stripe_customer_id: customer.id }, { onConflict: 'team_id', ignoreDuplicates: true }),
  )
  return (await readTeamSubscription(service, input.teamId))?.stripe_customer_id ?? customer.id
}

export type ActivateResult =
  | { ok: true; kind: 'activated' }
  | { ok: true; kind: 'checkout'; url: string }
  | { ok: false; reason: 'not_client' | 'payment_due' | 'not_configured' | 'agreement' | 'company_pays' | 'busy' }

/** The subscription changed between its read and the hold: the byrå is asked to try again, which then reads it as it is. */
const CHANGED_MEANWHILE = 'busy' as const

export interface ActivateInput {
  teamId: string
  teamName: string
  companyId: string
  userId: string
  userEmail: string | null
  /** The host the byrå works on (resolveRequestAppOrigin): Checkout returns there. */
  appOrigin: string
  locale: 'sv' | 'en'
}

/**
 * The byrå pays for the company. With a subscription that charges (active,
 * or trialing until the test ends) the company joins it at once: the
 * quantity goes up, prorated, and the grants are written before the answer.
 * Without one the byrå gets a Stripe Checkout for its first company, and the
 * webhook adds the company when the card is in (team-subscription.ts). While
 * the byrå's test runs, the first charge waits for its end.
 */
export async function activateByraPays(service: SupabaseClient, stripe: Stripe, input: ActivateInput): Promise<ActivateResult> {
  const { teamId, teamName, companyId, userId } = input
  const priceId = byraCompanyPriceId()
  if (!priceId) return { ok: false, reason: 'not_configured' }
  if (!(await isTeamClient(service, teamId, companyId))) return { ok: false, reason: 'not_client' }
  // An open-ended agreement covers every client already: nothing to pay for twice.
  const licence = await readTeamLicence(service, teamId)
  if (licence.kind === 'agreement') return { ok: false, reason: 'agreement' }
  // Paid twice otherwise, and the company's own payment wins every view of it.
  if (await companyPaysItself(service, companyId)) return { ok: false, reason: 'company_pays' }

  const row = await readTeamSubscription(service, teamId)
  const live = await liveTeamSubscription(stripe, teamId, row)

  if (live && (live.status === 'active' || live.status === 'trialing')) {
    const outcome = await withTeamLock(service, teamId, async () => {
      // As Stripe holds it now: one ended since it was read (a webhook, a
      // sweep, Stripe after failed payments) is never written back as live.
      const current = await stripe.subscriptions.retrieve(live.id)
      if (current.status !== 'active' && current.status !== 'trialing') return CHANGED_MEANWHILE
      const previous = await readPayer(service, companyId)
      const writtenAt = await writePayer(service, {
        company_id: companyId,
        team_id: teamId,
        payer: 'byra',
        chosen_by: userId,
        chosen_at: new Date().toISOString(),
        requested_at: null,
      })
      let settled: Stripe.Subscription
      try {
        settled = await syncTeamQuantity(service, stripe, teamId, current, { strict: true })
      } catch (err) {
        // Stripe did not take the new count: the company is not paid for, so
        // the choice goes back to what it was and the byrå can try again.
        await restorePayer(service, companyId, previous, writtenAt)
        throw err
      }
      await applyTeamSubscription(service, teamId, settled)
      return 'activated' as const
    })
    if (outcome === 'busy') return { ok: false, reason: 'busy' }
    return { ok: true, kind: 'activated' }
  }
  // A subscription that should charge but does not (a failed renewal, an
  // incomplete first payment): no company is added to it until it does.
  if (live) return { ok: false, reason: 'payment_due' }

  const customerId = row?.stripe_customer_id ?? (await claimByraCustomer(service, stripe, { teamId, teamName, email: input.userEmail }))

  const firstCharge = licence.kind === 'test' ? deferredFirstCharge(licence.endsAt) : null
  const trialEnd = firstCharge ? Math.floor(new Date(firstCharge).getTime() / 1000) : undefined

  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    line_items: [{ price: priceId, quantity: 1 }],
    // The price is net (tax-exclusive): Stripe Tax adds the moms, as for a
    // company's own subscription (billing/checkout).
    automatic_tax: { enabled: true },
    tax_id_collection: { enabled: true },
    billing_address_collection: 'required',
    customer_update: { name: 'auto', address: 'auto' },
    client_reference_id: teamId,
    // team_id routes the completion to the byrå (subscription-sync.ts);
    // never company_id, which would read as a company's own subscription.
    metadata: { team_id: teamId, activate_company_id: companyId, chosen_by: userId },
    // The company on the subscription too: until the completion has added
    // it, its first company is on its way (team-subscription.ts), however
    // late Stripe delivers the completion.
    subscription_data: {
      metadata: { team_id: teamId, [FIRST_COMPANY_KEY]: companyId },
      ...(trialEnd ? { trial_end: trialEnd } : {}),
    },
    locale: input.locale,
    success_url: `${input.appOrigin}/clients?access=paid`,
    cancel_url: `${input.appOrigin}/clients`,
  })
  if (!session.url) throw new Error('Stripe Checkout answered without a URL')
  return { ok: true, kind: 'checkout', url: session.url }
}

export type StopResult = { ok: true } | { ok: false; reason: 'not_paid_by_byra' | 'busy' }

/**
 * The byrå stops paying for the company: it leaves the subscription at once,
 * the unused part of the period is credited on the byrå's next invoice, and
 * the company is on the free plan from now.
 */
export async function stopByraPays(
  service: SupabaseClient,
  stripe: Stripe,
  input: { teamId: string; companyId: string },
): Promise<StopResult> {
  const { teamId, companyId } = input
  const previous = await readPayer(service, companyId)
  if (!previous || previous.payer !== 'byra' || previous.team_id !== teamId) return { ok: false, reason: 'not_paid_by_byra' }

  const outcome = await withTeamLock(service, teamId, async () => {
    // Only the choice this stop read: one made since (another stop, an ask
    // to pay) stays, and this stop has nothing left to do.
    const removed = await service
      .from('byra_company_payers')
      .delete()
      .eq('company_id', companyId)
      .eq('team_id', teamId)
      .eq('payer', 'byra')
      .eq('updated_at', previous.updated_at)
      .select('company_id')
    if (removed.error) throw new Error(`byra_company_payers write failed: ${removed.error.message}`)
    if (!removed.data || removed.data.length === 0) return 'changed' as const

    let settled: Stripe.Subscription | null
    try {
      const live = await liveTeamSubscription(stripe, teamId, await readTeamSubscription(service, teamId))
      // Through a failed payment too (past_due, unpaid): the byrå stops what it
      // is invoiced for, and its last company ends the subscription.
      settled = live ? await syncTeamQuantity(service, stripe, teamId, live, { endWhenEmpty: true, strict: true }) : null
    } catch (err) {
      // Stripe still charges for the company: the choice comes back, so the
      // byrå sees it and can stop it again. A choice made for the company
      // meanwhile (an ask to pay) stays.
      const restored: PayerWrite = {
        company_id: previous.company_id,
        team_id: previous.team_id,
        payer: previous.payer,
        chosen_by: previous.chosen_by,
        chosen_at: previous.chosen_at,
        requested_at: previous.requested_at,
      }
      throwOnWriteError(
        'byra_company_payers',
        await service.from('byra_company_payers').upsert(restored, { onConflict: 'company_id', ignoreDuplicates: true }),
      )
      throw err
    }
    if (settled) await applyTeamSubscription(service, teamId, settled)
    else await endPaidGrants(service, companyId, 'byra')
    return 'stopped' as const
  })
  if (outcome === 'busy') return { ok: false, reason: 'busy' }
  if (outcome === 'changed') return { ok: false, reason: 'not_paid_by_byra' }
  return { ok: true }
}

export type RequestResult =
  | { ok: true; recipients: number }
  | { ok: false; reason: 'not_client' | 'already_byra' | 'no_recipient' | 'mail_failed' | 'agreement' | 'company_pays' }
  | { ok: false; reason: 'recently_requested'; nextAt: string }

/**
 * Ask the company to start its own subscription: its own owners and admins
 * (client-contacts.ts) get a mail with the way to the company's Abonnemang,
 * where the plan is offered even while the byrå's test runs, its first
 * charge at the test's end. Asking again is a reminder, at most once per
 * PAY_REQUEST_PAUSE_DAYS. A company the byrå pays for is stopped first.
 */
export async function requestCompanyPays(
  service: SupabaseClient,
  input: { teamId: string; teamName: string; companyId: string; userId: string; log: Logger },
): Promise<RequestResult> {
  const { teamId, teamName, companyId, userId, log } = input
  if (!(await isTeamClient(service, teamId, companyId))) return { ok: false, reason: 'not_client' }
  const licence = await readTeamLicence(service, teamId)
  if (licence.kind === 'agreement') return { ok: false, reason: 'agreement' }
  if (await companyPaysItself(service, companyId)) return { ok: false, reason: 'company_pays' }
  const previous = await readPayer(service, companyId)
  if (previous?.payer === 'byra' && previous.team_id === teamId) return { ok: false, reason: 'already_byra' }
  if (previous?.payer === 'company' && previous.team_id === teamId && previous.requested_at) {
    const nextAt = new Date(new Date(previous.requested_at).getTime() + PAY_REQUEST_PAUSE_DAYS * 24 * 3600 * 1000)
    if (nextAt.getTime() > Date.now()) return { ok: false, reason: 'recently_requested', nextAt: nextAt.toISOString() }
  }

  const recipients = await clientContactEmails(service, teamId, companyId)
  if (recipients.length === 0) return { ok: false, reason: 'no_recipient' }

  // The ask is claimed before the mail goes, in one write that only the
  // first of two managers at the same moment wins: the loser mails nobody.
  const now = new Date().toISOString()
  const reminder = previous?.payer === 'company' && previous.team_id === teamId
  const pauseEnd = new Date(Date.now() + PAY_REQUEST_PAUSE_DAYS * 24 * 3600 * 1000).toISOString()
  let writtenAt: string
  if (reminder) {
    const claimed = await service
      .from('byra_company_payers')
      .update({ requested_at: now })
      .eq('company_id', companyId)
      .eq('updated_at', previous.updated_at)
      .select('updated_at')
    if (claimed.error) throw new Error(`byra_company_payers write failed: ${claimed.error.message}`)
    if (!claimed.data || claimed.data.length === 0) return { ok: false, reason: 'recently_requested', nextAt: pauseEnd }
    writtenAt = (claimed.data[0] as { updated_at: string }).updated_at
  } else if (!previous) {
    const inserted = await service
      .from('byra_company_payers')
      .insert({ company_id: companyId, team_id: teamId, payer: 'company', chosen_by: userId, chosen_at: now, requested_at: now })
      .select('updated_at')
      .single()
    if (inserted.error?.code === '23505') return { ok: false, reason: 'recently_requested', nextAt: pauseEnd }
    if (inserted.error) throw new Error(`byra_company_payers write failed: ${inserted.error.message}`)
    writtenAt = (inserted.data as { updated_at: string }).updated_at
  } else {
    // A row the company brought from another byrå: this byrå's ask replaces it.
    writtenAt = await writePayer(service, { company_id: companyId, team_id: teamId, payer: 'company', chosen_by: userId, chosen_at: now, requested_at: now })
  }

  const testEndsAt = licence.kind === 'test' ? licence.endsAt : null
  const sent = await sendByraPayRequestMail(service, {
    companyId,
    byraName: teamName,
    requesterId: userId,
    recipients,
    testEndsAt,
    chargeFrom: deferredFirstCharge(testEndsAt),
    reminder,
    log,
  }).catch((err) => {
    log.error('byrå pay request mail failed', err as Error, { companyId })
    return { emailSent: false }
  })
  if (!sent.emailSent) {
    // Nothing went out: the ask stands as it was, so the byrå can send it again at once.
    await restorePayer(service, companyId, previous, writtenAt)
    return { ok: false, reason: 'mail_failed' }
  }
  return { ok: true, recipients: recipients.length }
}

/**
 * The byrå's ask for the company to pay itself, as the company's own
 * Abonnemang reads it: the byrå's name, and while the byrå's test runs its
 * end and the date the company's first charge waits for (deferredFirstCharge). Null when the company was not
 * asked, has since left the byrå that asked, or the byrå's open-ended
 * agreement covers it now. Throws on a failed read.
 */
export async function readByraPayRequest(
  service: SupabaseClient,
  companyId: string,
): Promise<{ teamName: string; testEndsAt: string | null; chargeFrom: string | null } | null> {
  const payer = await readPayer(service, companyId)
  if (!payer || payer.payer !== 'company') return null
  const { data: company, error } = await service.from('companies').select('team_id').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`companies read failed: ${error.message}`)
  if ((company as { team_id: string | null } | null)?.team_id !== payer.team_id) return null
  const { data: team, error: teamError } = await service.from('teams').select('name, kind').eq('id', payer.team_id).maybeSingle()
  if (teamError) throw new Error(`teams read failed: ${teamError.message}`)
  const teamRow = team as { name: string; kind: string } | null
  if (!teamRow || teamRow.kind !== 'byra') return null
  const licence = await readTeamLicence(service, payer.team_id)
  // An open-ended agreement covers the company: the ask no longer holds.
  if (licence.kind === 'agreement') return null
  const testEndsAt = licence.kind === 'test' ? licence.endsAt : null
  return { teamName: teamRow.name, testEndsAt, chargeFrom: deferredFirstCharge(testEndsAt) }
}

/**
 * A client company that is being deleted leaves its byrå's choice: a company
 * the byrå pays for leaves the subscription (stopByraPays), so the byrå is
 * not charged for a company nobody can open, and an ask to pay is dropped.
 * Throws on a failed write or Stripe error; the delete then stops, as it
 * does when the company's own subscription cannot be ended.
 */
export async function releaseByraPaidCompany(service: SupabaseClient, stripe: () => Stripe, companyId: string): Promise<void> {
  let payer: PayerRow | null
  try {
    payer = await readPayer(service, companyId)
  } catch (err) {
    // A company delete never waits for byrå billing's migration.
    if (tableMissing(err)) return
    throw err
  }
  if (!payer) return
  // Stripe only for a company the byrå pays for: an installation without a
  // Stripe key deletes every other company as before.
  if (payer.payer === 'byra') {
    const stopped = await stopByraPays(service, stripe(), { teamId: payer.team_id, companyId })
    if (stopped.ok) return
    // Another change holds the byrå's subscription: the delete is tried again.
    if (stopped.reason === 'busy') throw new Error('the byrå subscription is busy with another change')
    // The choice changed in between: whatever it is now goes with the company.
  }
  throwOnWriteError('byra_company_payers', await service.from('byra_company_payers').delete().eq('company_id', companyId))
}
