/**
 * The company side of Peppol: its receiving registration (a participant id
 * published at the access point) and its request for Peppol access.
 *
 * One implementation behind the dashboard routes (GET/POST
 * /api/settings/peppol, POST /api/settings/peppol/access) and the operations
 * peppol.get-registration, peppol.register and peppol.request-access
 * (lib/operations/peppol.ts). The registration rules themselves (stale
 * pending rows, the receiving cap, the transport verdicts) stay in
 * lib/invoices/peppol-registration.ts; this module adds the gates in front of
 * them in the order the dashboard has always applied.
 *
 * Dry runs (the MCP staging preview too) read and never touch the network:
 * no pending row, no call to the access point, no mail.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { getBaseUrlForBrand, getSenderForCompany } from '@/lib/email/brand-sender'
import {
  generatePeppolPlanRequiredEmailHtml,
  generatePeppolPlanRequiredEmailSubject,
  generatePeppolPlanRequiredEmailText,
  PEPPOL_PLAN_REQUIRED_TEMPLATE,
} from '@/lib/email/peppol-plan-required-templates'
import { getEmailService } from '@/lib/email/service'
import {
  getPeppolAccess,
  getPeppolAccessSummary,
  peppolIncludedInPlan,
  requestPeppolAccess,
  type PeppolAccessSummary,
} from '@/lib/invoices/peppol-access'
import { applyPeppolPlanRule, peppolAddonSatisfied, peppolCompanyPays } from '@/lib/invoices/peppol-plan-rule'
import {
  countLivePeppolRegistrations,
  describePeppolParticipantEligibility,
  describePeppolReceivingEligibility,
  getPeppolReceivingCap,
  getPeppolRegistration,
  isStalePeppolPending,
  preparePeppolParticipant,
  PEPPOL_RECEIVING_DOCUMENT_TYPES,
  registerCompanyForPeppolReceiving,
  type PeppolParticipantEligibility,
  type PeppolRegistrationRow,
} from '@/lib/invoices/peppol-registration'
import {
  getPeppolTransport,
  getPeppolTransportAvailability,
  type PeppolTransport,
  type PeppolTransportAvailability,
} from '@/lib/invoices/peppol-transport'
import { sendsPeppolAsGln } from '@/lib/invoices/peppol-identifiers'
import { getCompanyRole } from '@/lib/auth/require-write'
import { requireCompanyAdmin } from '@/lib/operations/access'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { resolveMemberEmail } from '@/lib/notifications/member-email'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { formatOre, USAGE_PRICES } from '@/lib/usage/kinds'
import { askForMoreUsage, requestMoreUsage } from '@/lib/usage/requests'
import type { CompanySettings } from '@/types'

type ParticipantSettings = Pick<CompanySettings, 'org_number' | 'company_name' | 'vat_number' | 'city' | 'country' | 'entity_type' | 'peppol_gln'>

/**
 * The company settings the Peppol rules read: the registration's columns
 * (preparePeppolParticipant) and the sole trader's GLN (peppolSenderParticipant). The code is live a few
 * minutes before the migration that adds peppol_gln runs: without the column
 * the company has no GLN, and the read is answered without it.
 */
async function readParticipantSettings(supabase: SupabaseClient, companyId: string) {
  const read = await supabase
    .from('company_settings')
    .select('org_number, company_name, vat_number, city, country, entity_type, peppol_gln')
    .eq('company_id', companyId)
    .maybeSingle()
  if (!isMissingColumnError(read.error)) return read
  return supabase
    .from('company_settings')
    .select('org_number, company_name, vat_number, city, country, entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
}

/** See PeppolDoorOptions in peppol-send-service.ts: the dashboard passes a service-role client. */
interface DoorOptions {
  service?: SupabaseClient
}

async function resolveTransport(): Promise<{ transport: PeppolTransport; provider: string } | null> {
  const availability = await getPeppolTransportAvailability()
  if (!availability.available) return null
  const transport = await getPeppolTransport(availability.provider)
  return transport ? { transport, provider: availability.provider } : null
}

// ---------------------------------------------------------------------------
// Registration status
// ---------------------------------------------------------------------------

export interface PeppolRegistrationStatus {
  transport: PeppolTransportAvailability
  receiving_supported: boolean
  access: PeppolAccessSummary
  /**
   * The company has no Peppol yet (`none` or `requested`) and does not pay:
   * Peppol needs a paid plan first, and is switched on by itself once there
   * is one (lib/invoices/peppol-plan-rule.ts).
   */
  plan_required: boolean
  /**
   * The company has no Peppol yet, Peppol is not part of its plan, and the
   * add-on is not open: it switches on once the add-on is open (and the
   * company pays). An owner or an admin of a company with a payer opens it
   * with the order on the settings page; otherwise an operator does.
   */
  addon_required: boolean
  /** What the add-on costs, from the price registry (lib/usage/kinds.ts). */
  addon: PeppolAddonPrice
  /** Whether the company can use Peppol at all: send, which is what access opens. */
  participant: PeppolParticipantEligibility
  /** Whether it can also register to receive (a legal person only). */
  receiving_participant: PeppolParticipantEligibility
  /**
   * The company's own GLN, its Peppol id when it sends. `applicable` when its
   * org number is the owner's personnummer (sendsPeppolAsGln): only then is
   * the GLN used, and the settings page offers the field.
   */
  sender_gln: { applicable: boolean; value: string | null }
  registration: PeppolRegistrationRow | null
}

/** Whether a company without Peppol must start paying before it can have it. */
async function planRequired(service: SupabaseClient, companyId: string, access: PeppolAccessSummary): Promise<boolean> {
  if (access.status !== 'none' && access.status !== 'requested') return false
  return !(await peppolCompanyPays(service, companyId))
}

/** The Peppol add-on's price: a month, and the sends a month includes with the price above them. */
export interface PeppolAddonPrice {
  monthly_ore: number
  sends_included_per_month: number
  send_price_ore: number
}

export function peppolAddonPrice(): PeppolAddonPrice {
  return {
    monthly_ore: USAGE_PRICES.peppol_addon.unitPriceOre ?? 0,
    sends_included_per_month: USAGE_PRICES.peppol_send.includedPerMonth ?? 0,
    send_price_ore: USAGE_PRICES.peppol_send.unitPriceOre ?? 0,
  }
}

/** Whether a company without Peppol needs the add-on opened before it can have it. */
async function addonRequired(service: SupabaseClient, companyId: string, access: PeppolAccessSummary): Promise<boolean> {
  if (access.status !== 'none' && access.status !== 'requested') return false
  // A company with no row yet asks as a new company: Peppol is the add-on.
  return !(await peppolAddonSatisfied(service, companyId, access.status === 'requested' && access.included_in_plan))
}

/** Receiving status for the company: transport, access grant, eligibility and the registration row. */
export async function getPeppolRegistrationStatus(
  ctx: OperationContext,
  options: DoorOptions = {},
): Promise<OperationOutcome<PeppolRegistrationStatus>> {
  const { supabase, companyId } = ctx
  const service = options.service ?? supabase
  const availability = await getPeppolTransportAvailability()
  const resolved = await resolveTransport()
  try {
    const registration = resolved
      ? await getPeppolRegistration({ supabase, companyId, provider: resolved.provider })
      : null
    // Eligibility is answered up front so a company that cannot be a
    // participant (missing org number, a sole trader without a GLN) sees
    // why instead of an access request it could never use.
    const { data, error: settingsError } = await readParticipantSettings(supabase, companyId)
    // A failed read is a server error, never "no organisation number":
    // that verdict would hide the receiving offer from an eligible company.
    if (settingsError) throw new Error(`Failed to read company settings: ${settingsError.message}`)
    const settings = data as unknown as ParticipantSettings | null
    const missing: PeppolParticipantEligibility = { ok: false, code: 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED' }
    const access = await getPeppolAccessSummary({ supabase, service, companyId })
    return {
      ok: true,
      data: {
        transport: availability,
        receiving_supported: !!resolved?.transport.registerRecipient,
        access,
        plan_required: await planRequired(service, companyId, access),
        addon_required: await addonRequired(service, companyId, access),
        addon: peppolAddonPrice(),
        participant: settings ? describePeppolParticipantEligibility(settings) : missing,
        receiving_participant: settings ? describePeppolReceivingEligibility(settings) : missing,
        sender_gln: {
          applicable: settings ? sendsPeppolAsGln(settings) : false,
          value: settings?.peppol_gln ?? null,
        },
        registration,
      },
    }
  } catch (err) {
    return { ok: false, code: 'INTERNAL_ERROR', error: err }
  }
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

export interface PeppolRegisterResult {
  registration: PeppolRegistrationRow
}

/**
 * Publish the company's participant id (0007 + organisation number) at the
 * access point so other parties can send it e-invoices. `requireAdmin`
 * reserves it for owners and admins: the v1 and MCP doors set it (publishing
 * the company in the Peppol directory is a company-level decision on a
 * service-role door); the dashboard keeps its member-level gate for now.
 */
export async function registerPeppolParticipant(
  ctx: OperationContext,
  options: DoorOptions & { dryRun?: boolean; requireAdmin?: boolean } = {},
): Promise<OperationOutcome<PeppolRegisterResult>> {
  const { supabase, companyId, userId } = ctx
  const service = options.service ?? supabase

  if (options.requireAdmin) {
    const denied = await requireCompanyAdmin(
      ctx,
      'Bara ägare och administratörer kan registrera bolaget för Peppol-mottagning.',
    )
    if (denied) return denied
  }

  const resolved = await resolveTransport()
  if (!resolved) return { ok: false, code: 'PEPPOL_TRANSPORT_UNAVAILABLE' }
  if (await isSandboxCompany(supabase, companyId)) return { ok: false, code: 'PEPPOL_SANDBOX_NOT_ALLOWED' }

  // Receiving comes with access (a paid plan): whether to use it is the
  // company's own choice, recorded below when it switches receiving on.
  const access = await getPeppolAccess(service, companyId)
  if (!access || access.status !== 'enabled') return { ok: false, code: 'PEPPOL_ACCESS_REQUIRED' }

  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('org_number, company_name, vat_number, city, country, entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) return { ok: false, code: 'INTERNAL_ERROR', error: settingsError }
  if (!settings) return { ok: false, code: 'INVOICE_SEND_COMPANY_SETTINGS_MISSING' }
  const participantSettings = settings as unknown as ParticipantSettings

  try {
    if (options.dryRun) return await previewRegistration(service, companyId, resolved, participantSettings)

    // The choice is kept on the access row, where the inbound cron reads it:
    // a plan that ends withdraws the identifier, and one that comes back
    // keeps the choice. Guarded on `enabled` so a pause in between wins.
    if (!access.receive_enabled) {
      const { data: recorded, error } = await service
        .from('peppol_access')
        .update({ receive_enabled: true })
        .eq('company_id', companyId)
        .eq('status', 'enabled')
        .select('company_id')
      if (error) throw new Error(`Failed to record the receiving choice: ${error.message}`)
      // Paused since it was read: nothing is published without access.
      if ((recorded ?? []).length === 0) return { ok: false, code: 'PEPPOL_ACCESS_REQUIRED' }
    }

    const result = await registerCompanyForPeppolReceiving({
      service,
      companyId,
      userId,
      transport: resolved.transport,
      settings: participantSettings,
    })
    if (!result.ok) {
      if ('reason' in result) {
        // A transport verdict: the hosted detail and code travel in details.
        return { ok: false, code: result.code, details: { reason: result.detail, code: result.reason } }
      }
      return { ok: false, code: result.code }
    }
    return { ok: true, created: true, data: { registration: result.registration } }
  } catch (err) {
    return { ok: false, code: 'INTERNAL_ERROR', error: err }
  }
}

/** What a registration would do, as reads: the same refusals the commit answers before its network call. */
async function previewRegistration(
  service: SupabaseClient,
  companyId: string,
  resolved: { transport: PeppolTransport; provider: string },
  settings: ParticipantSettings,
): Promise<OperationOutcome<PeppolRegisterResult>> {
  if (!resolved.transport.registerRecipient) return { ok: false, code: 'PEPPOL_RECEIVING_UNSUPPORTED' }
  const prepared = preparePeppolParticipant(settings)
  if (!prepared.ok) return { ok: false, code: prepared.code }

  const existing = await getPeppolRegistration({ supabase: service, companyId, provider: resolved.provider })
  const live = existing && (existing.status === 'pending' || existing.status === 'registered') ? existing : null
  const stale = live !== null && isStalePeppolPending(live)
  if (!live || stale) {
    const cap = getPeppolReceivingCap()
    if (cap !== null) {
      const liveCount = await countLivePeppolRegistrations({ supabase: service, provider: resolved.provider })
      if (liveCount - (stale ? 1 : 0) >= cap) return { ok: false, code: 'PEPPOL_REGISTRATION_CAP_REACHED' }
    }
  }
  return {
    ok: true,
    dryRun: true,
    preview: {
      participant: prepared.participant,
      participant_id: `${prepared.participant.scheme}:${prepared.participant.identifier}`,
      business_card: prepared.businessCard,
      document_types: PEPPOL_RECEIVING_DOCUMENT_TYPES.map((d) => d.documentTypeId),
      transport_provider: resolved.provider,
      existing_registration_status: existing?.status ?? null,
      action: live && !stale ? 'republish' : stale ? 'retry_stale_attempt' : 'register',
      // Publishing at the access point is a network call: commit only.
      network_call: 'on_commit',
    },
  }
}

// ---------------------------------------------------------------------------
// Access request
// ---------------------------------------------------------------------------

/** The access request body, shared by the dashboard route and the operation. */
export const PeppolAccessRequestSchema = z.object({
  note: z.string().trim().max(1800).optional().describe('Free text kept with the request (what the company needs Peppol for).'),
  /** The company also wants to receive: published as soon as access is on. */
  wants_receiving: z.boolean().optional().describe('True when the company also wants to receive e-invoices via Peppol (opt-in; can also be switched on later).'),
})

export type PeppolAccessRequestInput = z.infer<typeof PeppolAccessRequestSchema>

export interface PeppolAccessRequestResult {
  access: PeppolAccessSummary
  created: boolean
  /** The company does not pay: Peppol is switched on by itself once it does. */
  plan_required: boolean
  /**
   * Peppol is not part of the plan and the add-on is still not open: it
   * switches on once an owner or an admin opens it on the settings page, or
   * an operator does.
   */
  addon_required: boolean
  /**
   * Today's add-on price, when the order stated another one: the add-on was
   * not opened at a price the person was not shown. Null otherwise.
   */
  addon_price_changed: PeppolAddonPrice | null
}

/**
 * The company asks for Peppol. The request row is written (service role;
 * nobody can grant themselves anything) and the plan rule decides at once
 * (lib/invoices/peppol-plan-rule.ts): a paying company whose Peppol is part
 * of its plan, or whose add-on is open, has Peppol when this returns. A
 * company that needs the add-on opens it with the order when the door
 * carries the price the person was shown (addonPriceStatedOre: the settings
 * page, which states the add-on's price beside the button), the person is
 * an owner or an admin, and the company has a payer: the rule is applied
 * again and Peppol is on when this returns. That holds for a first order
 * and for one made earlier that still waits for the add-on, so a company
 * that ordered through an agent or before it paid can open it itself. A
 * stated price that is not today's opens nothing, and the answer carries
 * today's (addon_price_changed). Through any other door, for any other
 * member and without a payer, the company keeps its request, the answer
 * says so, and support is mailed to open the add-on (lib/usage/requests.ts,
 * the same request as Begär fler). A company that does not pay is told a
 * paid plan is needed, and the person who asked is mailed the same.
 *
 * A company that cannot send (no org number, a sole trader without its own
 * GLN, no name) is refused with the eligibility code instead of a request
 * nobody could grant, and receiving is asked for only by a company that can
 * register (a legal person).
 */
export async function requestPeppolAccessForCompany(
  ctx: OperationContext,
  input: PeppolAccessRequestInput,
  options: DoorOptions & {
    dryRun?: boolean
    requireAdminForReceiving?: boolean
    /**
     * The add-on's monthly price, whole öre, as the page stated it beside
     * the button the person pressed: with it the order opens the add-on, for
     * an owner or an admin of a company with a payer, at that price or not
     * at all. Left out by the API and agent doors, which open no charge.
     */
    addonPriceStatedOre?: number | null
  } = {},
): Promise<OperationOutcome<PeppolAccessRequestResult>> {
  const { supabase, companyId, userId, log } = ctx
  const service = options.service ?? supabase
  const wantsReceiving = input.wants_receiving === true
  const note = input.note?.trim() || null

  // Receiving publishes the company in the Peppol directory once access is
  // on, so a door that reserves registering for owners and admins
  // (peppol.register) reserves choosing it here too.
  if (wantsReceiving && options.requireAdminForReceiving) {
    const denied = await requireCompanyAdmin(
      ctx,
      'Bara ägare och administratörer kan välja Peppol-mottagning för bolaget.',
    )
    if (denied) return denied
  }

  if (await isSandboxCompany(supabase, companyId)) return { ok: false, code: 'PEPPOL_SANDBOX_NOT_ALLOWED' }

  try {
    const { data: settings, error: settingsError } = await readParticipantSettings(supabase, companyId)
    // A failed read is a server error, never "no organisation number".
    if (settingsError) throw new Error(`Failed to read company settings: ${settingsError.message}`)
    if (!settings) return { ok: false, code: 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED' }
    const company = settings as unknown as ParticipantSettings
    const eligibility = describePeppolParticipantEligibility(company)
    if (!eligibility.ok) return { ok: false, code: eligibility.code }
    // A sole trader sends as its GLN but never registers to receive: asked
    // for, receiving is refused with its reason rather than recorded as a
    // choice the registration would refuse every day.
    if (wantsReceiving) {
      const receiving = describePeppolReceivingEligibility(company)
      if (!receiving.ok) return { ok: false, code: receiving.code }
    }

    if (options.dryRun) {
      const existing = await getPeppolAccess(service, companyId)
      if (existing?.status === 'enabled') return { ok: false, code: 'PEPPOL_ACCESS_ALREADY_ENABLED' }
      if (existing?.status === 'disabled') return { ok: false, code: 'PEPPOL_ACCESS_DISABLED' }
      const pays = await peppolCompanyPays(service, companyId)
      const addonOk = await peppolAddonSatisfied(service, companyId, existing?.status === 'requested' && peppolIncludedInPlan(existing))
      return {
        ok: true,
        dryRun: true,
        preview: {
          current_status: existing?.status ?? 'none',
          would_create_request: existing?.status !== 'requested',
          wants_receiving: wantsReceiving,
          note,
          // A paying company with Peppol in its plan or the add-on open has
          // Peppol on commit; otherwise the request is kept and the answer
          // says what is still needed.
          switches_on_now: pays && addonOk,
          plan_required: !pays,
          addon_required: !addonOk,
          addon: peppolAddonPrice(),
        },
      }
    }

    const result = await requestPeppolAccess({ service, companyId, userId, note, wantsReceiving })
    if (!result.ok) return { ok: false, code: result.code }

    const rule = await applyPeppolPlanRule({ service, companyIds: [companyId] })
    // Not the caller's failure: the request is recorded, and the inbound
    // cron applies the rule again within ten minutes.
    if (rule.failed.length > 0) log.error('peppol plan rule failed after a request', { companyId, failed: rule.failed })

    let summary = await getPeppolAccessSummary({ supabase: service, service, companyId })
    let plan_required = await planRequired(service, companyId, summary)
    let addon_required = await addonRequired(service, companyId, summary)
    let addon_price_changed: PeppolAddonPrice | null = null
    const statedAddonOre = options.addonPriceStatedOre ?? null
    // A door that asks orders once, with the request; the page's press may open an order that still waits.
    if (addon_required && (result.created || statedAddonOre !== null)) {
      const order = await orderAddon(ctx, service, statedAddonOre)
      if (order.priceChanged) addon_price_changed = peppolAddonPrice()
      // Whatever the order did, answer what the company has now: an add-on that opened never reads as still required.
      summary = await getPeppolAccessSummary({ supabase: service, service, companyId })
      plan_required = await planRequired(service, companyId, summary)
      addon_required = await addonRequired(service, companyId, summary)
    }
    if (plan_required && result.created) await mailPlanRequired(ctx, service, company, addon_required)
    return {
      ok: true,
      created: result.created,
      data: { access: summary, created: result.created, plan_required, addon_required, addon_price_changed },
    }
  } catch (err) {
    return { ok: false, code: 'INTERNAL_ERROR', error: err }
  }
}

/**
 * Orders the add-on for the company through the usage request every priced
 * kind uses (lib/usage/requests.ts). With `statedOre` (the monthly price the
 * settings page showed the person who pressed) an owner or an admin of a
 * company with a payer has the add-on opened at once, at that price, and
 * the plan rule applied with it; a price that is not today's opens nothing
 * and priceChanged is answered. Without it, and for anyone else, support is
 * mailed to open the add-on, with the SQL that does. The Peppol request row
 * is kept either way, so this is best-effort: an open request from earlier
 * today, or a mail that fails, is logged and the request stands.
 */
async function orderAddon(ctx: OperationContext, service: SupabaseClient, statedOre: number | null): Promise<{ priceChanged: boolean }> {
  const { companyId, userId, log } = ctx
  try {
    const email = await resolveMemberEmail(service, companyId, userId)
    const actor = { companyId, userId, email, log }
    let asked: Awaited<ReturnType<typeof requestMoreUsage>>
    if (statedOre === null) {
      asked = await askForMoreUsage(service, actor, { kind: 'peppol_addon', message: null })
    } else {
      // The same membership read the admin gates use: only an owner or an admin accepts the price.
      const role = await getCompanyRole(ctx.supabase, userId, { companyId })
      asked = await requestMoreUsage(service, { ...actor, role: role.ok ? role.role : null }, { kind: 'peppol_addon', message: null, unitPriceOre: statedOre })
    }
    if (asked.ok) return { priceChanged: false }
    if (asked.code === 'VALIDATION_ERROR' && asked.details?.reason === 'price_changed') return { priceChanged: true }
    if (asked.code !== 'USAGE_REQUEST_OPEN') log.warn('peppol add-on request not sent', { companyId, code: asked.code })
    return { priceChanged: false }
  } catch (err) {
    log.warn('peppol add-on request not sent', { companyId, reason: err instanceof Error ? err.message : String(err) })
    return { priceChanged: false }
  }
}

/**
 * Tells the person who asked, at once, that Peppol needs a paid plan, and
 * where to get one. Best-effort: the answer to the request and the settings
 * page say the same, so a mail that fails is logged and nothing else.
 */
async function mailPlanRequired(ctx: OperationContext, service: SupabaseClient, company: ParticipantSettings, addon: boolean): Promise<void> {
  const { companyId, userId, log } = ctx
  try {
    const email = await getEmailService()
    if (!email.isConfigured()) return
    const address = await resolveMemberEmail(service, companyId, userId)
    if (!address) return
    const sender = await getSenderForCompany(companyId)
    const data = {
      companyName: company.company_name?.trim() || 'bolaget',
      billingUrl: `${getBaseUrlForBrand(sender.brand)}/settings/billing`,
      appName: sender.brand?.appName,
      addonPrice: addon ? formatOre(peppolAddonPrice().monthly_ore) : undefined,
    }
    const sent = await email.sendEmail({
      to: address,
      subject: generatePeppolPlanRequiredEmailSubject(),
      html: generatePeppolPlanRequiredEmailHtml(data),
      text: generatePeppolPlanRequiredEmailText(data),
      fromName: sender.fromName ?? undefined,
      fromAddress: sender.fromAddress ?? undefined,
      replyTo: sender.replyTo ?? undefined,
      idempotencyKey: `${PEPPOL_PLAN_REQUIRED_TEMPLATE}:${companyId}:${userId}`,
    })
    // The address is the recipient's: not logged.
    if (!sent.success) log.warn('peppol plan-required mail failed', { companyId, template: PEPPOL_PLAN_REQUIRED_TEMPLATE, reason: sent.error })
  } catch (err) {
    log.warn('peppol plan-required mail failed', { companyId, template: PEPPOL_PLAN_REQUIRED_TEMPLATE, reason: err instanceof Error ? err.message : String(err) })
  }
}
