/**
 * More of a priced service than what is included. An owner or an admin on
 * the side that pays (openers.ts: for a byrå client its byrå pays for, the
 * byrå's own people) opens the charge with the press that states its price:
 * the company's usage_consents row is written at that price, when it is the
 * company's price today, and at the included amount, accepted by the person
 * who pressed (consent.ts). The press is stored as a
 * handled request (usage_requests), the record of who opened what and when,
 * any earlier request still unanswered is marked handled with it, the people
 * who decide get a receipt (charge-mails.ts), and support gets a notice with
 * nothing left to do. The same people turn it off again (closeUsageCharge).
 *
 * Everyone else asks: the request is stored and mailed to the people who
 * decide, who open the charge themselves. A company without a payer, one
 * where nobody who decides can be reached, and the Peppol add-on (ordered on
 * its own page) are mailed to support instead, with what an operator needs
 * to open the charge by hand: the company, who asked, the month's usage
 * against what is included, the price and who would pay. An operator answers
 * by opening the charge and setting handled_at. A door where no person
 * accepted a price (an API key, an agent) asks the same way and opens
 * nothing (askForMoreUsage).
 *
 * Bank payments keep their own request (lib/payments/allowance.ts), with
 * its own rule for who opens and a safety ceiling to ask past.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { OperationOutcome } from '@/lib/operations/types'
import { getBranding } from '@/lib/branding/service'
import { getEmailService } from '@/lib/email/service'
import { applyPeppolPlanRule } from '@/lib/invoices/peppol-plan-rule'
import { currentUsagePeriod } from '@/lib/payments/usage'
import { getSupportRecipientEmail } from '@/lib/support'
import type { CompanyRole } from '@/types'
import { sendUsageChargeMail, sendUsageChargeReceipt } from './charge-mails'
import { consentCovers, readOpenConsents, USAGE_CHARGE_TOO_OFTEN_SV, usageChargeTurnedOnTooOften } from './consent'
import { countCompanyUsage, countCompanyWaitingUsage } from './counters'
import { canTurnUsageChargeOff, formatOre, USAGE_GATED_KINDS, USAGE_GAUGE_KINDS, USAGE_INVOICE_LABELS, USAGE_PRICES, type UsageKind } from './kinds'
import { mayDecideUsageCharge, usageChargeContacts } from './openers'
import { openUsageRequestedAt } from './open-request'
import { readByraSubscriptions, readCompanyPayer, type ByraSubscription, type CompanyPayer } from './paying'
import { companyUnitPriceOre } from './peppol-addon'

/** One open request per company and kind a day: the operators answer by hand. */
export const USAGE_REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000

export interface UsageRequestCreated {
  /**
   * The stored request; null when the charge was open already, so nothing
   * was written, or when the charge opened and the record of the press could
   * not be stored.
   */
  request_id: string | null
  /** When the request was stored; for a charge open already, when it was opened. */
  created_at: string
  /**
   * Whether the charge is open when this answers: somebody who decides
   * about it (openers.ts) accepted the price the screen stated. False when
   * the request waits for an answer.
   */
  opened: boolean
  /** Who was mailed the request when nothing opened: the people who decide, or support. */
  asked?: 'deciders' | 'support'
}

interface UsageRequestActor {
  companyId: string
  userId: string
  email: string | null
  log: Logger
  /**
   * The person's role in the company, as the door read it. Only an owner or
   * an admin accepts a price for the company (openers.ts); left out or null,
   * the press asks.
   */
  role?: CompanyRole | null
}

interface UsageRequestInput {
  kind: UsageKind
  message: string | null
  /**
   * The unit price the screen stated to the person, whole öre: the charge
   * opens at it or not at all. Left out or null by a screen that only asks.
   */
  unitPriceOre?: number | null
}

type Refusal = Extract<OperationOutcome<never>, { ok: false }>

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** What the registry includes of a kind: its amount included once (signed documents), else the month's. */
function includedOf(kind: UsageKind): number {
  const price = USAGE_PRICES[kind]
  return price.includedOnce ?? price.includedPerMonth ?? 0
}

/**
 * Fler, from a person's own press. The charge opens at once
 * (openUsageCharge) when all of these hold: the screen stated a price, the
 * company has a payer, and the person decides about the charge
 * (mayDecideUsageCharge). Otherwise the press asks (askForMoreUsage).
 * Written as the service role: a browser session cannot write either table.
 * Never called from a door without a person's own press: an API key or an agent asks
 * through askForMoreUsage.
 */
export async function requestMoreUsage(
  service: SupabaseClient,
  actor: UsageRequestActor,
  input: UsageRequestInput,
  now: Date = new Date(),
): Promise<OperationOutcome<UsageRequestCreated>> {
  const statedPrice = input.unitPriceOre ?? null
  if (statedPrice === null) return storeAndMailRequest(service, actor, input, now, undefined)
  const payer = await readCompanyPayer(service, actor.companyId)
  if (!payer || !(await mayDecideUsageCharge(service, actor, input.kind, payer))) return storeAndMailRequest(service, actor, input, now, payer)
  return openUsageCharge(service, actor, input, statedPrice, payer, now)
}

/**
 * Store the request and mail the people who decide about the charge, or
 * support, opening nothing: what a person who does not decide gets, what a
 * company without a payer gets, and the whole of what a door without a
 * person's own press may do. Refused while the company has an open request for the kind younger than a day.
 * When the mail cannot be sent the row is removed again, so the person can
 * try later instead of waiting on a request nobody saw.
 */
export async function askForMoreUsage(
  service: SupabaseClient,
  actor: UsageRequestActor,
  input: UsageRequestInput,
  now: Date = new Date(),
): Promise<OperationOutcome<UsageRequestCreated>> {
  return storeAndMailRequest(service, actor, input, now, undefined)
}

/** The ask. `knownPayer` is the payer when the caller has read it already (null: none); undefined reads it for the mail. */
async function storeAndMailRequest(
  service: SupabaseClient,
  actor: UsageRequestActor,
  input: UsageRequestInput,
  now: Date,
  knownPayer: CompanyPayer | null | undefined,
): Promise<OperationOutcome<UsageRequestCreated>> {
  const since = new Date(now.getTime() - USAGE_REQUEST_WINDOW_MS).toISOString()
  const requestedAt = await openUsageRequestedAt(service, actor.companyId, input.kind, since)
  if (requestedAt) return { ok: false, code: 'USAGE_REQUEST_OPEN', details: { requested_at: requestedAt } }

  const emailService = await getEmailService()
  if (!emailService.isConfigured()) {
    actor.log.warn('email service not configured: usage request not sent')
    return { ok: false, code: 'USAGE_REQUEST_NOT_SENT' }
  }

  const [facts, unitPrice] = await Promise.all([
    readUsageFacts(service, actor.companyId, input.kind, knownPayer, actor.log),
    companyUnitPriceOre(service, actor.companyId, input.kind),
  ])

  const { data: inserted, error: insertError } = await service
    .from('usage_requests')
    .insert({ company_id: actor.companyId, kind: input.kind, requested_by: actor.userId, message: input.message })
    .select('id, created_at')
    .single()
  if (insertError) throw insertError
  const row = inserted as { id: string; created_at: string }

  // The people who decide open it themselves. The Peppol add-on is ordered on its own page, which says that we open it.
  const payer = facts.payer
  const contacts = payer && input.kind !== 'peppol_addon' ? await usageChargeContacts(service, actor.companyId, payer) : []
  if (contacts.length > 0) {
    const asked = await sendUsageChargeMail(service, {
      mail: 'ask',
      kind: input.kind,
      included: facts.included,
      unitPriceOre: unitPrice ?? 0,
      companyId: actor.companyId,
      actor,
      recipients: contacts,
      message: input.message,
      log: actor.log,
    })
    if (asked) {
      actor.log.info('usage request sent to the people who decide', { requestId: row.id, kind: input.kind, recipients: contacts.length })
      return { ok: true, data: { request_id: row.id, created_at: row.created_at, opened: false, asked: 'deciders' }, created: true }
    }
  }

  const openSql =
    `insert into usage_consents (company_id, kind, unit_price_ore, included, accepted_by) values ` +
    `('${actor.companyId}', '${input.kind}', ${unitPrice ?? 0}, ${facts.included}, '<din user id>');`
  const instruction = 'Öppna avgiften för företaget och sätt handled_at på förfrågan:'
  const result = await emailService.sendEmail(
    usageMail(actor, input, facts, unitPrice, row.id, {
      subject: USAGE_INVOICE_LABELS[input.kind],
      who: 'Begärt av',
      footerText: `${instruction}\n${openSql}`,
      footerHtml: `<p>${instruction}</p><pre>${escapeHtml(openSql)}</pre>`,
    }),
  )
  if (!result.success) {
    actor.log.error('usage request mail failed', new Error(result.error ?? 'unknown'), { requestId: row.id })
    const { error: removeError } = await service.from('usage_requests').delete().eq('id', row.id).eq('company_id', actor.companyId)
    if (removeError) actor.log.error('unsent usage request could not be removed', removeError, { requestId: row.id })
    return { ok: false, code: 'USAGE_REQUEST_NOT_SENT' }
  }
  actor.log.info('usage request sent', { requestId: row.id, kind: input.kind, messageId: result.messageId })
  return { ok: true, data: { request_id: row.id, created_at: row.created_at, opened: false, asked: 'support' }, created: true }
}

/** The kind has no charge this door opens: bank payments open through their own, and a kind without a price has none. */
function notOpenable(): Refusal {
  return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'kind', reason: 'not_requestable' } }
}

/** The one-open-row index refused the insert (usage_consents_one_open): another press opened the charge first. */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505'
}

/**
 * Opens the charge for a company with a payer: the company's usage_consents
 * row at the company's price today and what the registry includes, accepted
 * by the person who pressed. The price the screen stated must be that price:
 * one that moved since is answered with today's (price_changed) and nothing
 * opens, so nobody accepts a price they were not shown. A charge open
 * already at a price that covers today's is left as it is and nothing is
 * written. An open row at an older, lower price is closed first: one open
 * row per company and kind, and a row that covers today's price is never
 * closed, so two presses at once leave one of them open. Once the row is
 * written the charge is open and the answer says so, whatever happens to
 * the record of the press, the Peppol rule, the receipt and the notice to
 * support.
 */
async function openUsageCharge(
  service: SupabaseClient,
  actor: UsageRequestActor,
  input: UsageRequestInput,
  statedPrice: number,
  payer: CompanyPayer,
  now: Date,
): Promise<OperationOutcome<UsageRequestCreated>> {
  const { kind } = input
  // Bank payments open through their own door, where what is included is the company's allowance.
  if (kind === 'bank_payment' || !USAGE_GATED_KINDS.has(kind)) return notOpenable()
  const unitPrice = await companyUnitPriceOre(service, actor.companyId, kind)
  // No price, no charge: a row is never written at nothing.
  if (unitPrice === null || unitPrice <= 0) return notOpenable()
  if (statedPrice !== unitPrice) {
    return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'unit_price_ore', reason: 'price_changed', unit_price_ore: unitPrice } }
  }
  const included = includedOf(kind)

  const open = (await readOpenConsents(service, actor.companyId)).get(kind)
  if (open && consentCovers(open, kind, unitPrice)) {
    return { ok: true, data: { request_id: null, created_at: open.accepted_at, opened: true } }
  }
  if (await usageChargeTurnedOnTooOften(service, actor.companyId, kind, now)) return { ok: false, code: 'RATE_LIMITED', messageSv: USAGE_CHARGE_TOO_OFTEN_SV }

  const at = now.toISOString()
  const { error: closeError } = await service
    .from('usage_consents')
    .update({ revoked_at: at, revoked_by: actor.userId })
    .eq('company_id', actor.companyId)
    .eq('kind', kind)
    .is('revoked_at', null)
    // Only a row that no longer covers today's price: one another press wrote a moment ago stays open.
    .lt('unit_price_ore', unitPrice)
  if (closeError) throw closeError
  const { error: consentError } = await service.from('usage_consents').insert({
    company_id: actor.companyId,
    kind,
    unit_price_ore: unitPrice,
    included,
    accepted_by: actor.userId,
    accepted_at: at,
  })
  if (consentError) {
    // Another press opened the charge between the read above and this insert: open is what was asked for.
    if (isUniqueViolation(consentError)) return { ok: true, data: { request_id: null, created_at: at, opened: true } }
    throw consentError
  }

  // The charge is open from here: nothing below may turn the answer into a failure.
  const requestId = await recordOpening(service, actor, input, at)
  actor.log.info('usage charge opened', { requestId, kind, unitPriceOre: unitPrice, included })
  if (kind === 'peppol_addon') await applyPeppolPlanRuleNow(service, actor, now)
  await sendUsageChargeReceipt(service, actor, 'on', { kind, included, unitPriceOre: unitPrice }, payer)
  await sendOpenedNotice(service, actor, input, payer, unitPrice, requestId)
  return { ok: true, data: { request_id: requestId, created_at: at, opened: true }, created: true }
}

/**
 * Turns a charge off: the open row is closed, and the service stops at what
 * is included from now on. What was used while it was on is billed with the
 * month (consent.ts readConsentsDuring). The people who turn it on turn it
 * off (openers.ts), also after the company's payer is gone. A charge that is
 * off already answers the same. Bank payments close here too.
 */
export async function closeUsageCharge(
  service: SupabaseClient,
  actor: UsageRequestActor,
  kind: UsageKind,
  now: Date = new Date(),
): Promise<OperationOutcome<{ kind: UsageKind; open: false }>> {
  if (!canTurnUsageChargeOff(kind)) return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'kind', reason: 'not_closable' } }
  const payer = await readCompanyPayer(service, actor.companyId)
  if (!(await mayDecideUsageCharge(service, actor, kind, payer))) {
    const who = payer?.kind === 'byra' ? `${payer.teamName} betalar och` : 'En ägare eller administratör'
    return { ok: false, code: 'FORBIDDEN', messageSv: `${who} behöver stänga av det.`, details: { reason: 'not_decider' } }
  }
  const { data, error } = await service
    .from('usage_consents')
    .update({ revoked_at: now.toISOString(), revoked_by: actor.userId })
    .eq('company_id', actor.companyId)
    .eq('kind', kind)
    .is('revoked_at', null)
    .select('included, unit_price_ore')
  if (error) throw error
  const closed = ((data ?? []) as Array<{ included: number; unit_price_ore: number }>)[0]
  if (closed) {
    actor.log.info('usage charge closed', { kind })
    await sendUsageChargeReceipt(service, actor, 'off', { kind, included: closed.included, unitPriceOre: closed.unit_price_ore }, payer)
  }
  return { ok: true, data: { kind, open: false } }
}

/**
 * The record of an opening in usage_requests: every unanswered request of
 * the company and kind is marked handled, and the press is stored as a
 * handled row. Best effort, since the charge is open already: a failed write
 * is logged and null is answered (the usage_consents row still says who
 * accepted what and when).
 */
async function recordOpening(service: SupabaseClient, actor: UsageRequestActor, input: UsageRequestInput, at: string): Promise<string | null> {
  try {
    const { error: handledError } = await service
      .from('usage_requests')
      .update({ handled_at: at })
      .eq('company_id', actor.companyId)
      .eq('kind', input.kind)
      .is('handled_at', null)
    if (handledError) actor.log.error('usage requests not marked handled after the charge opened', handledError, { kind: input.kind })
    const { data: inserted, error: insertError } = await service
      .from('usage_requests')
      .insert({ company_id: actor.companyId, kind: input.kind, requested_by: actor.userId, message: input.message, created_at: at, handled_at: at })
      .select('id, created_at')
      .single()
    if (insertError) {
      actor.log.error('the press that opened a usage charge was not stored', insertError, { kind: input.kind })
      return null
    }
    return (inserted as { id: string } | null)?.id ?? null
  } catch (error) {
    actor.log.error('the press that opened a usage charge was not stored', error, { kind: input.kind })
    return null
  }
}

/**
 * The open add-on is what lets the plan rule switch Peppol on
 * (lib/invoices/peppol-plan-rule.ts): applied for the company now, so its
 * Peppol is on when the press is answered. A failure is not the person's:
 * the charge is open, and the inbound cron applies the rule again within ten
 * minutes.
 */
async function applyPeppolPlanRuleNow(service: SupabaseClient, actor: UsageRequestActor, now: Date): Promise<void> {
  try {
    const rule = await applyPeppolPlanRule({ service, companyIds: [actor.companyId], now })
    if (rule.failed.length > 0) actor.log.error('peppol plan rule failed after the add-on opened', { companyId: actor.companyId, failed: rule.failed })
  } catch (error) {
    actor.log.error('peppol plan rule failed after the add-on opened', error, { companyId: actor.companyId })
  }
}

/** A notice, not a question: the charge is open whatever happens to the mail. */
async function sendOpenedNotice(
  service: SupabaseClient,
  actor: UsageRequestActor,
  input: UsageRequestInput,
  payer: CompanyPayer,
  unitPrice: number,
  requestId: string | null,
): Promise<void> {
  try {
    const emailService = await getEmailService()
    if (!emailService.isConfigured()) return
    const facts = await readUsageFacts(service, actor.companyId, input.kind, payer, actor.log)
    // The price as the stop says it (gate.ts): a kind counted as a state costs per month.
    const monthly = USAGE_GAUGE_KINDS.has(input.kind)
    const price = formatOre(unitPrice)
    const terms = facts.included > 0 ? `${price} st${monthly ? ' i månaden' : ''} över ${facts.included} som ingår` : `${price} ${monthly ? 'i månaden' : 'st'}`
    const footer = `Avgiften öppnades direkt: ${terms}. Inget att göra.`
    const result = await emailService.sendEmail(
      usageMail(actor, input, facts, unitPrice, requestId ?? '(inte sparad)', {
        subject: `${USAGE_INVOICE_LABELS[input.kind]}, öppnat`,
        who: 'Öppnat av',
        footerText: footer,
        footerHtml: `<p>${escapeHtml(footer)}</p>`,
      }),
    )
    if (!result.success) actor.log.warn('usage charge notice not sent', { requestId, error: result.error ?? 'unknown' })
  } catch (error) {
    actor.log.warn('usage charge notice not sent', { requestId, error: error instanceof Error ? error.message : String(error) })
  }
}

/** What support reads about a company's use of a kind: the company, the use so far against what is included, and who pays. */
interface UsageFacts {
  company: { name: string | null; org_number: string | null } | null
  /** YYYY-MM in Stockholm time. */
  period: string
  /** A kind included once (signed documents) counts every unit so far against what is included in all. */
  once: boolean
  included: number
  used: number
  usedBefore: number
  /** Documents out for signature, holding places in what is included (gate.ts). */
  waiting: number
  payer: CompanyPayer | null
  /** For a company its byrå pays for: the byrå's own subscription, where the byrå has the company on one (readByraSubscription). */
  byraSubscription: ByraSubscription | null
}

/**
 * The byrå's own subscription for the company, where the byrå pays for it on
 * one that pays or is starting (paying.ts readByraSubscriptions). Read for
 * the mail's wording alone, so best effort: a failed read is logged and
 * answers null, which words the line as for a byrå's agreement.
 */
async function readByraSubscription(service: SupabaseClient, companyId: string, teamId: string | null, log: Logger): Promise<ByraSubscription | null> {
  if (!teamId) return null
  try {
    return (await readByraSubscriptions(service, new Map([[companyId, teamId]]))).get(companyId) ?? null
  } catch (error) {
    log.warn('byrå subscription not read for the usage mail', { companyId, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/** `knownPayer` as in storeAndMailRequest: undefined reads it. */
async function readUsageFacts(
  service: SupabaseClient,
  companyId: string,
  kind: UsageKind,
  knownPayer: CompanyPayer | null | undefined,
  log: Logger,
): Promise<UsageFacts> {
  const period = currentUsagePeriod()
  const once = USAGE_PRICES[kind].includedOnce !== undefined
  const [used, usedBefore, waiting, payer, companyRead] = await Promise.all([
    countCompanyUsage(service, companyId, kind, period),
    once ? countCompanyUsage(service, companyId, kind, period, { before: true }) : Promise.resolve(0),
    countCompanyWaitingUsage(service, companyId, kind),
    knownPayer === undefined ? readCompanyPayer(service, companyId) : Promise.resolve(knownPayer),
    service.from('companies').select('name, org_number, team_id').eq('id', companyId).maybeSingle(),
  ])
  const company = (companyRead.data ?? null) as { name: string | null; org_number: string | null; team_id?: string | null } | null
  const byraSubscription = payer?.kind === 'byra' ? await readByraSubscription(service, companyId, company?.team_id ?? null, log) : null
  return { company, period, once, included: includedOf(kind), used, usedBefore, waiting, payer, byraSubscription }
}

/**
 * Who pays, as support reads it. A byrå's agreement is billed by hand. A
 * byrå's own subscription takes the lines where they can wait for its next
 * invoice: with its first payment while that is still to come, else when it
 * renews every month; one that renews once a year is billed by hand
 * (close-period.ts), and this line cannot tell the two apart, so it says so.
 */
function payerLine(payer: CompanyPayer | null, byraSubscription: ByraSubscription | null): string {
  if (!payer) return 'ingen (provperiod eller utan abonnemang)'
  if (payer.kind === 'byra') {
    if (!byraSubscription) return `byrån ${payer.teamName}, faktureras för hand`
    return byraSubscription.firstChargePending
      ? `byrån ${payer.teamName}, på byråns abonnemang, dras med dess första betalning`
      : `byrån ${payer.teamName}, på byråns abonnemang (ett årsabonnemang faktureras för hand)`
  }
  if (payer.kind === 'agreement') return 'eget avtal utan abonnemang, faktureras företaget för hand'
  return payer.firstChargePending ? 'eget abonnemang, dras med första betalningen när provperioden slutar' : 'eget abonnemang'
}

/** The mail to support about a request or an opened charge: who, which company, the use so far, the price, who pays, and what to do. */
function usageMail(
  actor: UsageRequestActor,
  input: UsageRequestInput,
  facts: UsageFacts,
  unitPrice: number | null,
  requestId: string,
  parts: { subject: string; who: string; footerText: string; footerHtml: string },
) {
  const { company, period, once, included, used, usedBefore, waiting } = facts
  const lines: Array<[string, string]> = [
    ['Företag', company?.name ?? '(namn saknas)'],
    ['Organisationsnummer', company?.org_number ?? '(saknas)'],
    ['Företags-id', actor.companyId],
    [parts.who, actor.email ?? actor.userId],
    ['Tjänst', USAGE_INVOICE_LABELS[input.kind]],
    once ? ['Använt totalt', `${usedBefore + used} av ${included} som ingår`] : [`Använt ${period}`, `${used} av ${included} som ingår`],
    // Why a company with places left was stopped: documents out for signature hold them (gate.ts).
    ...(waiting > 0 ? [['Väntar på underskrift', `${waiting} dokument, räknas mot det som ingår`] as [string, string]] : []),
    ['Pris därutöver', formatOre(unitPrice ?? 0)],
    ['Betalas av', payerLine(facts.payer, facts.byraSubscription)],
    ['Förfrågan', requestId],
  ]
  const message = input.message ?? ''
  const text = `${lines.map(([label, value]) => `${label}: ${value}`).join('\n')}${message ? `\n\nMeddelande:\n${message}` : ''}\n\n${parts.footerText}`
  const html = `${lines.map(([label, value]) => `<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`).join('')}${
    message ? `<hr /><p><strong>Meddelande:</strong></p><p>${escapeHtml(message).replace(/\n/g, '<br />')}</p>` : ''
  }<hr />${parts.footerHtml}`
  return {
    to: getSupportRecipientEmail(),
    subject: `[${getBranding().appName.toLowerCase()} användning] ${parts.subject}: ${company?.name ?? actor.companyId}`,
    html,
    text,
    replyTo: actor.email ?? undefined,
  }
}
