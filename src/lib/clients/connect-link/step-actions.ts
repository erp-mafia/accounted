/**
 * The steps a person takes on a client connect link, after the BankID
 * identification. Each acts as the person who sent the link, for the company
 * the link names, through the door the app's own screens use:
 *
 *   - bank: a signatory link of the bank feed (lib/bank-feed/invites.ts), the
 *     /koppla flow the person is sent through and comes back from.
 *   - skatteverket: the deep link into Skatteverket's e-service with the app
 *     pre-filled as ombud (lib/skatteverket/ombud-link.ts), and the check on
 *     return.
 *   - kivra: the Kivra receive connection (lib/digital-mailboxes/connect.ts),
 *     which the person activates at Kivra, and the check on return. Only a
 *     person the register lists as signing for the company: Kivra's own door
 *     asks the same of the proof the identification left
 *     (clientLinkSignatoryProof).
 *
 * Outcomes, never throws for a refusal: the routes turn a code into the
 * structured error, whose sentence the page shows. The person has no account,
 * so a refusal written for someone in the app is answered with the link's own
 * (REFUSAL_ON_LINK).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createSignatoryLink } from '@/lib/bank-feed/invites'
import { withBankChosen } from '@/lib/bank-feed/signatory-link-url'
import { activatePendingKivra, connectKivraReceive, loadCompanyIdentity } from '@/lib/digital-mailboxes/connect'
import { getConnection } from '@/lib/digital-mailboxes/connections'
import { getDigitalMailboxProviders } from '@/lib/digital-mailboxes/providers'
import type { Logger } from '@/lib/logger'
import { resolveOmbudLinkServices } from '@/lib/skatteverket/ombud-link'
import { senderIsCompanyAdmin, type ClientLinkRow } from './links'
import type { ClientLinkIdentity } from './sitting'
import { readCompanyConnections } from './steps'

export type StepOutcome<T> = { ok: true; data: T } | { ok: false; code: string }

interface StepContext {
  service: SupabaseClient
  link: Pick<ClientLinkRow, 'id' | 'company_id' | 'created_by' | 'steps' | 'skatteverket_confirmed_at'>
  identity: Pick<ClientLinkIdentity, 'signatory'>
  log: Logger
}

function asks(ctx: StepContext, step: ClientLinkRow['steps'][number]): boolean {
  return ctx.link.steps.includes(step)
}

/**
 * Refusals whose own sentence sends the reader to a page of the app (connect
 * under Inställningar, archive the other company) or speaks of their login,
 * with the link's refusal that says who can help instead. A code not listed is
 * answered as it is: its sentence holds for anyone ("try again in a while").
 */
const REFUSAL_ON_LINK: Readonly<Record<string, string>> = {
  NOT_AVAILABLE: 'CLIENT_LINK_STEP_UNAVAILABLE',
  SKV_ORG_NUMBER_MISSING: 'CLIENT_LINK_STEP_UNAVAILABLE',
  ORG_NUMBER_CONTESTED: 'CLIENT_LINK_ORG_NUMBER_SHARED',
  ORG_NUMBER_PROVEN_TWICE: 'CLIENT_LINK_ORG_NUMBER_SHARED',
  DIGITAL_MAILBOX_ORG_NUMBER_SHARED: 'CLIENT_LINK_ORG_NUMBER_SHARED',
  DIGITAL_MAILBOX_SIGNATORY_BANKID_REQUIRED: 'CLIENT_LINK_NOT_SIGNATORY',
  DIGITAL_MAILBOX_NOT_SIGNATORY: 'CLIENT_LINK_NOT_SIGNATORY',
  DIGITAL_MAILBOX_ORG_NUMBER_MISSING: 'CLIENT_LINK_STEP_UNAVAILABLE',
  DIGITAL_MAILBOX_NOT_CONFIGURED: 'CLIENT_LINK_STEP_UNAVAILABLE',
}

/** A step refused elsewhere, as the link answers it; the reason itself goes to the log. */
function refusedOnLink(ctx: StepContext, step: ClientLinkRow['steps'][number], reason: string): { ok: false; code: string } {
  const code = REFUSAL_ON_LINK[reason] ?? reason
  ctx.log.info('client link step refused', { step, reason, answered: code })
  return { ok: false, code }
}

/**
 * The bank: a fresh signatory link for this sitting; the page sends the
 * person through it. With the bank the person chose on the link (`bic`), the
 * signatory link names it and carries the chosen-bank flag, so its flow opens
 * at that bank's BankID; without one, the flow opens at the bank list.
 */
export async function startBankStep(ctx: StepContext, choice: { bic?: string | null } = {}): Promise<StepOutcome<{ url: string }>> {
  if (!asks(ctx, 'bank') || !(await senderIsCompanyAdmin(ctx.service, ctx.link))) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  const connections = await readCompanyConnections(ctx.service, ctx.link.company_id)
  if (connections.bank !== 'open') return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  const bic = choice.bic ?? null
  const created = await createSignatoryLink({
    companyId: ctx.link.company_id,
    createdBy: ctx.link.created_by,
    bic,
    offerPayments: false,
    supabase: ctx.service,
  })
  if (!created.ok) return { ok: false, code: created.code }
  // createSignatoryLink has no dry run: it always answers the link it made.
  if (!('data' in created)) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  return { ok: true, data: { url: bic ? withBankChosen(created.data.url) : created.data.url } }
}

/** Skatteverket: the deep link, or that the app is appointed already. */
export async function startSkatteverketStep(
  ctx: StepContext,
): Promise<StepOutcome<{ alreadyAppointed: true } | { alreadyAppointed: false; url: string }>> {
  if (!asks(ctx, 'skatteverket')) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  const services = await resolveOmbudLinkServices()
  if (!services) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  const minted = await services.ombudLinkForCompany({ service: ctx.service, companyId: ctx.link.company_id, userId: ctx.link.created_by })
  if (!minted.ok) return refusedOnLink(ctx, 'skatteverket', minted.code)
  return { ok: true, data: minted.data.alreadyAppointed ? { alreadyAppointed: true } : { alreadyAppointed: false, url: minted.data.url } }
}

/**
 * Back from Skatteverket, the person says they are done ("Jag är klar"): ask
 * the register (at most once a minute per company; the stored state answers
 * in between). While it does not list the appointment yet, the person's word
 * is recorded on the link (skatteverket_confirmed_at), which makes the step
 * done from their side; the byrå still sees it as waiting until the register
 * lists it.
 */
export async function checkSkatteverketStep(ctx: StepContext): Promise<StepOutcome<{ confirmedAt: string | null }>> {
  if (!asks(ctx, 'skatteverket')) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  const services = await resolveOmbudLinkServices()
  if (!services) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  const checked = await services.checkOmbudForCompany({ service: ctx.service, companyId: ctx.link.company_id, userId: ctx.link.created_by })
  if (!checked.ok) return refusedOnLink(ctx, 'skatteverket', checked.code)
  if (checked.data.state === 'waiting' && !ctx.link.skatteverket_confirmed_at) {
    const confirmedAt = new Date().toISOString()
    const { error } = await ctx.service
      .from('client_connect_links')
      .update({ skatteverket_confirmed_at: confirmedAt })
      .eq('id', ctx.link.id)
      .is('skatteverket_confirmed_at', null)
    if (error) throw error
    return { ok: true, data: { confirmedAt } }
  }
  return { ok: true, data: { confirmedAt: ctx.link.skatteverket_confirmed_at } }
}

/** Kivra: start reading the company's Kivra Företag inbox; the URL is where the person activates it at Kivra, null once Kivra has it. */
export async function startKivraStep(ctx: StepContext): Promise<StepOutcome<{ url: string | null }>> {
  if (!asks(ctx, 'kivra') || !(await senderIsCompanyAdmin(ctx.service, ctx.link))) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  if (!ctx.identity.signatory) return { ok: false, code: 'CLIENT_LINK_NOT_SIGNATORY' }
  const outcome = await connectKivraReceive(ctx.service, { companyId: ctx.link.company_id, userId: ctx.link.created_by, log: ctx.log })
  if (!outcome.ok) return refusedOnLink(ctx, 'kivra', outcome.code)
  return { ok: true, data: { url: outcome.data.onboardingUrl } }
}

/** Back from Kivra: ask Kivra whether the activation landed (the webhook usually has it already). */
export async function checkKivraStep(ctx: StepContext): Promise<StepOutcome<null>> {
  if (!asks(ctx, 'kivra')) return { ok: false, code: 'CLIENT_LINK_STEP_UNAVAILABLE' }
  const kivra = getDigitalMailboxProviders().kivra
  const connection = await getConnection(ctx.service, ctx.link.company_id, 'kivra')
  if (!kivra || connection?.receive_state !== 'pending') return { ok: true, data: null }
  const identity = await loadCompanyIdentity(ctx.service, ctx.link.company_id)
  if (!identity?.orgNumber) return { ok: true, data: null }
  const activation = await activatePendingKivra(ctx.service, kivra, connection, identity.orgNumber, ctx.log)
  if (!activation.ok) return refusedOnLink(ctx, 'kivra', activation.code)
  return { ok: true, data: null }
}
