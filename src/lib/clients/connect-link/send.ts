/**
 * The byrå's side of a client connect link: what the send dialog shows for a
 * client, and sending a link. Runs on the byrå person's own session (the
 * route has checked they are in the byrå team and that the company is one of
 * its live clients); the table's guard checks their reach again and stamps
 * them as the sender.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import type { Logger } from '@/lib/logger'
import { readSandboxFlag } from '@/lib/sandbox/guard'
import { createClientLink, describeClientLink, isCompanyAdmin, latestClientLinks, type ClientLinkRow } from './links'
import { sendClientLinkInviteMail } from './mail'
import { linkAnswered } from './sitting'
import {
  ADMIN_ONLY_STEPS,
  CLIENT_LINK_STEPS,
  defaultSteps,
  orderSteps,
  readCompanyConnections,
  stepState,
  type ClientLinkStep,
  type CompanyConnections,
  type StepState,
} from './steps'

export const SendClientLinkSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  /** What to ask for; left out, every step the company still needs. */
  steps: z.array(z.enum(CLIENT_LINK_STEPS)).min(1).max(CLIENT_LINK_STEPS.length).optional(),
  note: z
    .string()
    .trim()
    .max(500)
    .nullish()
    .transform((value) => (value ? value : null)),
})

export type SendClientLinkInput = z.infer<typeof SendClientLinkSchema>

export interface ClientLinkScope {
  teamId: string
  companyId: string
  /** The byrå person sending. */
  userId: string
}

/** The latest link as the byrå sees it: who to, when, and how far the person got. */
export interface ClientLinkStatus {
  id: string
  recipient_email: string | null
  created_at: string
  opened_at: string | null
  finished_at: string | null
  expires_at: string
  expired: boolean
  steps: ClientLinkStep[]
}

export interface ClientLinkDialogView {
  /** Each step with where the company stands on it now; `unavailable` steps cannot be asked for here. */
  steps: Array<{ step: ClientLinkStep; state: StepState }>
  /** What a new link asks for unless the byrå says otherwise. */
  defaults: ClientLinkStep[]
  /**
   * Steps the company still needs that this sender may not ask for: the bank
   * and Kivra connect an outside service, which only a company owner or admin
   * may ask for (ADMIN_ONLY_STEPS). Empty for an owner or admin.
   */
  withheld: ClientLinkStep[]
  latest: ClientLinkStatus | null
  /** The address the last link went to, to fill the field with. */
  suggested_email: string | null
}

export function linkStatus(link: ClientLinkRow, now: number = Date.now()): ClientLinkStatus {
  return {
    id: link.id,
    recipient_email: link.recipient_email,
    created_at: link.created_at,
    opened_at: link.opened_at,
    finished_at: link.finished_at,
    expires_at: link.expires_at,
    expired: Date.parse(link.expires_at) <= now,
    steps: link.steps,
  }
}

/**
 * Whether the byrå has what the PEP question would give: a kundkännedom record
 * of the client, or a firmatecknare's own answer on an earlier link.
 */
async function hasKycRecord(supabase: SupabaseClient, scope: ClientLinkScope): Promise<boolean> {
  const [records, answers] = await Promise.all([
    supabase.from('byra_client_kyc').select('id', { count: 'exact', head: true }).eq('team_id', scope.teamId).eq('company_id', scope.companyId),
    supabase
      .from('client_connect_identities')
      .select('id', { count: 'exact', head: true })
      .eq('team_id', scope.teamId)
      .eq('company_id', scope.companyId)
      // A firmatecknare's answer: anyone else's leaves the question on the next link.
      .eq('signatory', true)
      .not('answered_at', 'is', null),
  ])
  if (records.error) throw records.error
  if (answers.error) throw answers.error
  return (records.count ?? 0) > 0 || (answers.count ?? 0) > 0
}

/** The steps the company needs that this sender may not ask for. */
function withheldSteps(connections: CompanyConnections, senderAdmin: boolean): ClientLinkStep[] {
  if (senderAdmin) return []
  return ADMIN_ONLY_STEPS.filter((step) => {
    const state = stepState(step, connections, NO_PROGRESS)
    return state === 'open' || (step === 'kivra' && state === 'waiting')
  })
}

const NO_PROGRESS = { answered: false, skatteverketConfirmed: false }

export async function loadClientLinkDialog(supabase: SupabaseClient, service: SupabaseClient, scope: ClientLinkScope): Promise<ClientLinkDialogView> {
  const [connections, kyc, latest, senderAdmin] = await Promise.all([
    readCompanyConnections(service, scope.companyId),
    hasKycRecord(supabase, scope),
    latestClientLinks(supabase, [scope.companyId]),
    isCompanyAdmin(service, scope.companyId, scope.userId),
  ])
  const link = latest.get(scope.companyId) ?? null
  const progress = link
    ? { answered: await linkAnswered(service, link.id), skatteverketConfirmed: link.skatteverket_confirmed_at !== null }
    : NO_PROGRESS
  const withheld = withheldSteps(connections, senderAdmin)
  return {
    steps: CLIENT_LINK_STEPS.map((step) => ({
      step,
      state: step === 'kyc' && kyc ? 'done' : withheld.includes(step) ? 'unavailable' : stepState(step, connections, progress),
    })),
    defaults: defaultSteps(connections, { hasKycRecord: kyc, senderAdmin }),
    withheld,
    latest: link ? linkStatus(link) : null,
    suggested_email: link?.recipient_email ?? null,
  }
}

/** What a send came to; a dry run makes no link and answers what it would ask for, with no URL. */
export type SendClientLinkOutcome =
  | { ok: true; data: { url: string | null; expires_at: string | null; email_sent: boolean; steps: ClientLinkStep[] } }
  | { ok: false; code: 'CLIENT_LINK_NOTHING_TO_ASK' | 'RATE_LIMITED' | 'SANDBOX_BLOCKED'; details?: Record<string, unknown> }

/**
 * Links per client company in 24 hours: a link mails the client under the
 * firm's brand and each brings BankID starts, so a script cannot send a
 * stream of them; a person resending a few times stays far below.
 */
export const CLIENT_LINK_SENDS_PER_DAY = 10

async function sentToday(service: SupabaseClient, companyId: string, now: number): Promise<number> {
  const { count, error } = await service
    .from('client_connect_links')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .gte('created_at', new Date(now - 24 * 60 * 60 * 1000).toISOString())
  if (error) throw error
  return count ?? 0
}

/**
 * Make the link and mail it. The steps asked for are the byrå's choice, less
 * any that cannot be offered for the company here or that this sender may not
 * ask for; left out, every step the company still needs. A link with nothing
 * to ask is not made, nor one past CLIENT_LINK_SENDS_PER_DAY. A dry run makes
 * every one of these checks and no link.
 */
export async function sendClientLink(
  supabase: SupabaseClient,
  service: SupabaseClient,
  scope: ClientLinkScope,
  input: SendClientLinkInput,
  log: Logger,
  options: { dryRun?: boolean } = {},
): Promise<SendClientLinkOutcome> {
  // A sandbox's client is made up: no link asks a real person for BankID or
  // a bank, also as a dry run. A flag that cannot be read refuses.
  if ((await readSandboxFlag(service, scope.companyId)) !== false) return { ok: false, code: 'SANDBOX_BLOCKED' }
  const [connections, kyc, senderAdmin] = await Promise.all([
    readCompanyConnections(service, scope.companyId),
    hasKycRecord(supabase, scope),
    isCompanyAdmin(service, scope.companyId, scope.userId),
  ])
  const offerable = (step: ClientLinkStep) =>
    step === 'kyc' || ((senderAdmin || !ADMIN_ONLY_STEPS.includes(step)) && stepState(step, connections, NO_PROGRESS) !== 'unavailable')
  const steps = input.steps ? orderSteps(input.steps).filter(offerable) : defaultSteps(connections, { hasKycRecord: kyc, senderAdmin })
  if (steps.length === 0) return { ok: false, code: 'CLIENT_LINK_NOTHING_TO_ASK' }
  if ((await sentToday(service, scope.companyId, Date.now())) >= CLIENT_LINK_SENDS_PER_DAY) {
    return { ok: false, code: 'RATE_LIMITED', details: { limit: CLIENT_LINK_SENDS_PER_DAY, window: '24h' } }
  }
  if (options.dryRun) return { ok: true, data: { url: null, expires_at: null, email_sent: false, steps } }

  const created = await createClientLink({
    supabase,
    createdBy: scope.userId,
    service,
    teamId: scope.teamId,
    companyId: scope.companyId,
    steps,
    recipientEmail: input.email,
    note: input.note,
  })
  const description = await describeClientLink(service, created.link)
  const emailSent = await sendClientLinkInviteMail({
    companyId: scope.companyId,
    companyName: description.companyName,
    requester: description.requester,
    steps,
    email: input.email,
    url: created.url,
    note: input.note,
    expiresAt: created.link.expires_at,
    log,
  })
  if (emailSent) {
    await service.from('client_connect_links').update({ mail_sent_at: new Date().toISOString() }).eq('id', created.link.id)
  }
  return { ok: true, data: { url: created.url, expires_at: created.link.expires_at, email_sent: emailSent, steps } }
}
