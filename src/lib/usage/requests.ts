/**
 * More of a priced service than what is included. For a company with a
 * payer (paying.ts) the press that asks opens the charge at once: the screen
 * stated the price, so the company's usage_consents row is written at
 * today's price and included amount, accepted by the person who pressed
 * (consent.ts). The press is stored as a handled request (usage_requests),
 * the record of who opened what and when, any earlier request still
 * unanswered is marked handled with it, and support gets a notice with
 * nothing left to do.
 *
 * A company without a payer asks instead (Begär fler): the request is stored
 * and mailed to support with what an operator needs to open the charge by
 * hand: the company, who asked, the month's usage against what is included,
 * the price and who would pay. An operator answers by opening the charge and
 * setting handled_at. A door where no person accepted a price (an API key,
 * an agent) asks the same way and opens nothing (askForMoreUsage).
 *
 * Bank payments keep their own request (lib/payments/allowance.ts), which
 * opens the same way and has a safety ceiling to ask past.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { OperationOutcome } from '@/lib/operations/types'
import { getBranding } from '@/lib/branding/service'
import { getEmailService } from '@/lib/email/service'
import { applyPeppolPlanRule } from '@/lib/invoices/peppol-plan-rule'
import { currentUsagePeriod } from '@/lib/payments/usage'
import { getSupportRecipientEmail } from '@/lib/support'
import { consentCovers, readOpenConsents } from './consent'
import { countCompanyUsage, countCompanyWaitingUsage } from './counters'
import { formatOre, USAGE_GATED_KINDS, USAGE_GAUGE_KINDS, USAGE_INVOICE_LABELS, USAGE_PRICES, type UsageKind } from './kinds'
import { openUsageRequestedAt } from './open-request'
import { readCompanyPayer, type CompanyPayer } from './paying'
import { companyUnitPriceOre } from './peppol-addon'

/** One open request per company and kind a day: the operators answer by hand. */
export const USAGE_REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000

export interface UsageRequestCreated {
  /** The stored request; null when the charge was open already, so nothing was written. */
  request_id: string | null
  /** When the request was stored; for a charge open already, when it was opened. */
  created_at: string
  /**
   * Whether the charge is open when this answers: the company has a payer,
   * so the person accepted the price the screen stated. False when the
   * request waits for an operator.
   */
  opened: boolean
}

type UsageRequestActor = { companyId: string; userId: string; email: string | null; log: Logger }
type UsageRequestInput = { kind: UsageKind; message: string | null }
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
 * Fler, from a screen that stated the price to the person pressing. A
 * company with a payer has the charge opened at once (openUsageCharge); a
 * company without one asks, and an operator answers (askForMoreUsage).
 * Written as the service role: a browser session cannot write either table.
 * Never called from a door without a person's own press: an API key or an
 * agent asks through askForMoreUsage.
 */
export async function requestMoreUsage(
  service: SupabaseClient,
  actor: UsageRequestActor,
  input: UsageRequestInput,
  now: Date = new Date(),
): Promise<OperationOutcome<UsageRequestCreated>> {
  const payer = await readCompanyPayer(service, actor.companyId)
  if (payer) return openUsageCharge(service, actor, input, payer, now)
  return storeAndMailRequest(service, actor, input, now, null)
}

/**
 * Store the request and mail support, opening nothing: what a company
 * without a payer gets, and the whole of what a door without a person's own
 * press may do. Refused while the company has an open request for the kind
 * younger than a day. When the mail cannot be sent the row is removed again,
 * so the person can try later instead of waiting on a request nobody saw.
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
    readUsageFacts(service, actor.companyId, input.kind, knownPayer),
    companyUnitPriceOre(service, actor.companyId, input.kind),
  ])

  const { data: inserted, error: insertError } = await service
    .from('usage_requests')
    .insert({ company_id: actor.companyId, kind: input.kind, requested_by: actor.userId, message: input.message })
    .select('id, created_at')
    .single()
  if (insertError) throw insertError
  const row = inserted as { id: string; created_at: string }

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
  return { ok: true, data: { request_id: row.id, created_at: row.created_at, opened: false }, created: true }
}

/** The kind has no charge this door opens: bank payments open through their own, and a kind without a price has none. */
function notOpenable(): Refusal {
  return { ok: false, code: 'VALIDATION_ERROR', details: { field: 'kind', reason: 'not_requestable' } }
}

/**
 * Opens the charge for a company with a payer: the company's usage_consents
 * row at the company's price today and what the registry includes, accepted
 * by the person who pressed. A charge open already at a price that covers
 * today's is left as it is and nothing is written. An open row at an older,
 * lower price is closed first: one open row per company and kind. The press
 * is stored as a handled request, together with any earlier one still
 * unanswered, and support gets a notice.
 */
async function openUsageCharge(
  service: SupabaseClient,
  actor: UsageRequestActor,
  input: UsageRequestInput,
  payer: CompanyPayer,
  now: Date,
): Promise<OperationOutcome<UsageRequestCreated>> {
  const { kind } = input
  // Bank payments open through their own door, where what is included is the company's allowance.
  if (kind === 'bank_payment' || !USAGE_GATED_KINDS.has(kind)) return notOpenable()
  const unitPrice = await companyUnitPriceOre(service, actor.companyId, kind)
  // No price, no charge: a row is never written at nothing.
  if (unitPrice === null || unitPrice <= 0) return notOpenable()
  const included = includedOf(kind)

  const open = (await readOpenConsents(service, actor.companyId)).get(kind)
  if (open && consentCovers(open, kind, unitPrice)) {
    return { ok: true, data: { request_id: null, created_at: open.accepted_at, opened: true } }
  }

  const at = now.toISOString()
  const { error: closeError } = await service
    .from('usage_consents')
    .update({ revoked_at: at, revoked_by: actor.userId })
    .eq('company_id', actor.companyId)
    .eq('kind', kind)
    .is('revoked_at', null)
  if (closeError) throw closeError
  const { error: consentError } = await service.from('usage_consents').insert({
    company_id: actor.companyId,
    kind,
    unit_price_ore: unitPrice,
    included,
    accepted_by: actor.userId,
    accepted_at: at,
  })
  if (consentError) throw consentError

  const { error: handledError } = await service
    .from('usage_requests')
    .update({ handled_at: at })
    .eq('company_id', actor.companyId)
    .eq('kind', kind)
    .is('handled_at', null)
  if (handledError) throw handledError
  const { data: inserted, error: insertError } = await service
    .from('usage_requests')
    .insert({ company_id: actor.companyId, kind, requested_by: actor.userId, message: input.message, created_at: at, handled_at: at })
    .select('id, created_at')
    .single()
  if (insertError) throw insertError
  const row = inserted as { id: string; created_at: string }
  actor.log.info('usage charge opened', { requestId: row.id, kind, unitPriceOre: unitPrice, included })

  if (kind === 'peppol_addon') await applyPeppolPlanRuleNow(service, actor, now)
  await sendOpenedNotice(service, actor, input, payer, unitPrice, row.id)
  return { ok: true, data: { request_id: row.id, created_at: row.created_at, opened: true }, created: true }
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
  requestId: string,
): Promise<void> {
  try {
    const emailService = await getEmailService()
    if (!emailService.isConfigured()) return
    const facts = await readUsageFacts(service, actor.companyId, input.kind, payer)
    // The price as the stop says it (gate.ts): a kind counted as a state costs per month.
    const monthly = USAGE_GAUGE_KINDS.has(input.kind)
    const price = formatOre(unitPrice)
    const terms = facts.included > 0 ? `${price} st${monthly ? ' i månaden' : ''} över ${facts.included} som ingår` : `${price} ${monthly ? 'i månaden' : 'st'}`
    const footer = `Avgiften öppnades direkt: ${terms}. Inget att göra.`
    const result = await emailService.sendEmail(
      usageMail(actor, input, facts, unitPrice, requestId, {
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
}

/** `knownPayer` as in storeAndMailRequest: undefined reads it. */
async function readUsageFacts(
  service: SupabaseClient,
  companyId: string,
  kind: UsageKind,
  knownPayer: CompanyPayer | null | undefined,
): Promise<UsageFacts> {
  const period = currentUsagePeriod()
  const once = USAGE_PRICES[kind].includedOnce !== undefined
  const [used, usedBefore, waiting, payer, companyRead] = await Promise.all([
    countCompanyUsage(service, companyId, kind, period),
    once ? countCompanyUsage(service, companyId, kind, period, { before: true }) : Promise.resolve(0),
    countCompanyWaitingUsage(service, companyId, kind),
    knownPayer === undefined ? readCompanyPayer(service, companyId) : Promise.resolve(knownPayer),
    service.from('companies').select('name, org_number').eq('id', companyId).maybeSingle(),
  ])
  const company = (companyRead.data ?? null) as { name: string | null; org_number: string | null } | null
  return { company, period, once, included: includedOf(kind), used, usedBefore, waiting, payer }
}

function payerLine(payer: CompanyPayer | null): string {
  if (!payer) return 'ingen (provperiod eller utan abonnemang)'
  if (payer.kind === 'byra') return `byrån ${payer.teamName}, faktureras för hand`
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
    ['Betalas av', payerLine(facts.payer)],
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
