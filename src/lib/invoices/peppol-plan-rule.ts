/**
 * Peppol access follows the company's plan and, where Peppol is not part of
 * it, the add-on.
 *
 * A company that can send over Peppol (an organisationsnummer, or a sole
 * trader's own GLN, and a name; describePeppolParticipantEligibility), pays,
 * and either has Peppol as part of its plan (peppol_access.included_in_plan,
 * every company that had it switched on before the add-on existed) or has
 * the add-on open (a usage_consents row for peppol_addon at today's price,
 * written when an owner or an admin of a company with a payer orders Peppol
 * on the settings page, else by an operator) gets Peppol: sending, capped at
 * PEPPOL_MONTHLY_SENDS transmissions a calendar month, and receiving when it
 * chose to and can register (a legal person). Any other company keeps its
 * request, is told what it still needs (a paid plan, the add-on, or both),
 * and is switched on by the first run after it has them.
 *
 * A company whose plan ends is paused, not removed: its row goes back to
 * `requested` with `disabled_at` stamped, the inbound cron withdraws its
 * receiving id (withdrawRevokedPeppolRegistrations reads any status but
 * `enabled` as revoked), and paying again switches it back on with the cap
 * and receiving choice it had. A row the operators set to `disabled` is never
 * touched.
 *
 * Applied in three places: right after a request (requestPeppolAccessForCompany),
 * right after the add-on opens (lib/usage/requests.ts), and on every inbound
 * cron run, every ten minutes, which catches a plan that starts or ends, an
 * agreement granted by hand, and requests made before the rule existed.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { getCompanyIdsWithCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { consentCovers, readOpenConsentsByCompany } from '@/lib/usage/consent'
import { USAGE_PRICES } from '@/lib/usage/kinds'
import { peppolIncludedInPlan, type PeppolAccessRow } from './peppol-access'
import { describePeppolParticipantEligibility, describePeppolReceivingEligibility } from './peppol-registration'

/** Transmissions a paying company may send per calendar month (Europe/Stockholm). */
export const PEPPOL_MONTHLY_SENDS = 10

/** `enabled_by` on a row this rule switched on; the daily report finds them by it. */
export const PEPPOL_PLAN_RULE_ACTOR = 'automatic: paid plan'

/**
 * How a request made before the receiving choice had a column carried it: as
 * a marker in the note. Read so those requests get what they asked for.
 */
const LEGACY_RECEIVING_MARKER = '[vill ta emot e-fakturor]'

const IN_CHUNK = 100

/**
 * Which of these companies pay: an unexpired grant that is not the seeded
 * 30-day trial. That is a Stripe subscription (active, past due, or trialing
 * with a card on file), a manual or comp grant, or a byrå agreement on the
 * company's team. Archived companies never count. Every transmission costs
 * Accounted per document, so the trial does not open Peppol, the same way it
 * does not open bank payments (lib/payments/orders/pilot.ts). email_send
 * stands for the plan: every paid source grants it with the other paid keys,
 * and no company switch turns it off.
 */
export async function peppolPaidCompanyIds(
  service: SupabaseClient,
  companyIds: readonly string[],
): Promise<Set<string>> {
  return getCompanyIdsWithCapability(service, companyIds, CAPABILITY.email_send, { excludeTrial: true })
}

/** Whether one company pays, as peppolPaidCompanyIds decides it. */
export async function peppolCompanyPays(service: SupabaseClient, companyId: string): Promise<boolean> {
  return (await peppolPaidCompanyIds(service, [companyId])).has(companyId)
}

export interface PeppolPlanRuleResult {
  enabled: string[]
  paused: string[]
  failed: Array<{ companyId: string; reason: string }>
}

type RuleRow = Pick<PeppolAccessRow, 'company_id' | 'status' | 'max_sends' | 'receive_enabled' | 'request_note' | 'enabled_at' | 'included_in_plan'>

type RuleRowsPage = PromiseLike<{ data: RuleRow[] | null; error: { message: string; code?: string } | null }>

interface RuleRowsQuery extends RuleRowsPage {
  in(column: string, values: readonly string[]): RuleRowsQuery
  order(column: string, options: { ascending: boolean }): RuleRowsQuery
  range(from: number, to: number): RuleRowsQuery
}

/**
 * The open rows' columns. `beforeAddon` reads them without included_in_plan:
 * the code is live a few minutes before the migration that adds it runs, and
 * until then every company's Peppol is part of its plan, as it was. Literal
 * select strings, so the schema guard can check every column.
 */
function ruleRowsQuery(service: SupabaseClient, beforeAddon: boolean): RuleRowsQuery {
  const query = beforeAddon
    ? service.from('peppol_access').select('company_id, status, max_sends, receive_enabled, request_note, enabled_at')
    : service.from('peppol_access').select('company_id, status, max_sends, receive_enabled, request_note, enabled_at, included_in_plan')
  return query.in('status', ['requested', 'enabled']) as unknown as RuleRowsQuery
}

async function readRuleRowsWith(service: SupabaseClient, beforeAddon: boolean, companyIds?: readonly string[]): Promise<RuleRow[]> {
  if (!companyIds) {
    return fetchAllRows<RuleRow>(({ from, to }) =>
      ruleRowsQuery(service, beforeAddon).order('company_id', { ascending: true }).range(from, to),
    )
  }
  const rows: RuleRow[] = []
  for (let i = 0; i < companyIds.length; i += IN_CHUNK) {
    const { data, error } = await ruleRowsQuery(service, beforeAddon).in('company_id', companyIds.slice(i, i + IN_CHUNK))
    if (error) throw Object.assign(new Error(`Failed to read Peppol access: ${error.message}`), { code: error.code })
    rows.push(...(data ?? []))
  }
  return rows
}

async function readRuleRows(service: SupabaseClient, companyIds?: readonly string[]): Promise<RuleRow[]> {
  try {
    return await readRuleRowsWith(service, false, companyIds)
  } catch (err) {
    if (!isMissingColumnError(err as { code?: string })) throw err
    const rows = await readRuleRowsWith(service, true, companyIds)
    return rows.map((row) => ({ ...row, included_in_plan: true }))
  }
}

/**
 * Which of these companies have the Peppol add-on open: a usage_consents row
 * for peppol_addon that covers today's price (lib/usage/consent.ts), written
 * by the order of an owner or an admin of a company with a payer, or by an
 * operator (lib/usage/requests.ts).
 */
export async function peppolAddonOpenCompanyIds(
  service: SupabaseClient,
  companyIds: readonly string[],
): Promise<Set<string>> {
  const open = new Set<string>()
  if (companyIds.length === 0) return open
  const consents = await readOpenConsentsByCompany(service, [...companyIds])
  for (const [companyId, byKind] of consents) {
    if (consentCovers(byKind.get('peppol_addon'), 'peppol_addon', USAGE_PRICES.peppol_addon.unitPriceOre)) open.add(companyId)
  }
  return open
}

/** Whether one company may have Peppol by the add-on rule: part of its plan, or the add-on open. */
export async function peppolAddonSatisfied(
  service: SupabaseClient,
  companyId: string,
  includedInPlan: boolean,
): Promise<boolean> {
  if (includedInPlan) return true
  return (await peppolAddonOpenCompanyIds(service, [companyId])).has(companyId)
}

/**
 * Which of these companies can send over Peppol, and which of those can also
 * register to receive, as the access request and the registration decide it.
 */
async function participantCompanyIds(
  service: SupabaseClient,
  companyIds: readonly string[],
): Promise<{ sending: Set<string>; receiving: Set<string> }> {
  const sending = new Set<string>()
  const receiving = new Set<string>()
  for (let i = 0; i < companyIds.length; i += IN_CHUNK) {
    const chunk = companyIds.slice(i, i + IN_CHUNK)
    const withGln = await service
      .from('company_settings')
      .select('company_id, org_number, company_name, vat_number, city, country, entity_type, is_sandbox, peppol_gln')
      .in('company_id', chunk)
    // Live a few minutes before the migration that adds peppol_gln runs:
    // without the column no company has a GLN yet.
    const { data, error } = isMissingColumnError(withGln.error)
      ? await service
        .from('company_settings')
        .select('company_id, org_number, company_name, vat_number, city, country, entity_type, is_sandbox')
        .in('company_id', chunk)
      : withGln
    if (error) throw new Error(`Failed to read company settings: ${error.message}`)
    for (const row of (data ?? []) as Array<Parameters<typeof describePeppolParticipantEligibility>[0] & { company_id: string; is_sandbox: boolean | null }>) {
      if (row.is_sandbox || !describePeppolParticipantEligibility(row).ok) continue
      sending.add(row.company_id)
      if (describePeppolReceivingEligibility(row).ok) receiving.add(row.company_id)
    }
  }
  return { sending, receiving }
}

/**
 * A row that was on before (paused, now paying again) keeps the receiving
 * choice it had, an operator's send-only grant included; only a first
 * switch-on reads the legacy marker.
 */
function wantsReceiving(row: RuleRow): boolean {
  if (row.enabled_at !== null) return row.receive_enabled
  return row.receive_enabled || (row.request_note ?? '').includes(LEGACY_RECEIVING_MARKER)
}

/**
 * Apply the rule to these companies' rows, or to every open row when no ids
 * are given. Each write is guarded on the status it read, so an operator's
 * change in between wins. A failed write is reported and the rest go on; the
 * next run tries it again.
 */
export async function applyPeppolPlanRule(args: {
  service: SupabaseClient
  companyIds?: readonly string[]
  now?: Date
}): Promise<PeppolPlanRuleResult> {
  const { service } = args
  const result: PeppolPlanRuleResult = { enabled: [], paused: [], failed: [] }
  const rows = await readRuleRows(service, args.companyIds)
  if (rows.length === 0) return result

  const paid = await peppolPaidCompanyIds(service, rows.map((row) => row.company_id))
  // Peppol not part of the plan needs the add-on open before it switches
  // on. Only the switch-on is gated: a company on already is never paused
  // here for it, an operator does that by hand.
  const paidRequests = rows.filter((row) => row.status === 'requested' && paid.has(row.company_id))
  const addonOpen = await peppolAddonOpenCompanyIds(
    service,
    paidRequests.filter((row) => !peppolIncludedInPlan(row)).map((row) => row.company_id),
  )
  const waiting = paidRequests.filter((row) => peppolIncludedInPlan(row) || addonOpen.has(row.company_id))
  const lapsed = rows.filter((row) => row.status === 'enabled' && !paid.has(row.company_id))
  const participants = waiting.length > 0
    ? await participantCompanyIds(service, waiting.map((row) => row.company_id))
    : { sending: new Set<string>(), receiving: new Set<string>() }
  const now = (args.now ?? new Date()).toISOString()

  for (const row of waiting) {
    if (!participants.sending.has(row.company_id)) continue
    // A first switch-on gets the standard cap; a paused company comes back
    // with the cap it had, an operator's unlimited (null) included.
    const firstTime = row.enabled_at === null
    const { data, error } = await service
      .from('peppol_access')
      .update({
        status: 'enabled',
        enabled_at: now,
        enabled_by: PEPPOL_PLAN_RULE_ACTOR,
        disabled_at: null,
        // A sole trader sends as its GLN and never registers to receive.
        receive_enabled: wantsReceiving(row) && participants.receiving.has(row.company_id),
        ...(firstTime ? { max_sends: row.max_sends ?? PEPPOL_MONTHLY_SENDS } : {}),
      })
      .eq('company_id', row.company_id)
      .eq('status', 'requested')
      .select('company_id')
    if (error) result.failed.push({ companyId: row.company_id, reason: error.message })
    else if ((data ?? []).length > 0) result.enabled.push(row.company_id)
  }

  for (const row of lapsed) {
    const { data, error } = await service
      .from('peppol_access')
      .update({ status: 'requested', disabled_at: now })
      .eq('company_id', row.company_id)
      .eq('status', 'enabled')
      .select('company_id')
    if (error) result.failed.push({ companyId: row.company_id, reason: error.message })
    else if ((data ?? []).length > 0) result.paused.push(row.company_id)
  }
  return result
}
