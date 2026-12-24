/**
 * Client connect links (public.client_connect_links, migration
 * 20261216224000): a byrå sends a client company's representative one link
 * that connects the company without an Accounted account. This module makes
 * a link, finds it by its token, and says who sent it for which company.
 *
 * A link is inserted on the sender's own session, so the table's guard
 * decides who may (a byrå member who reaches the client for writing) and
 * stamps them as the sender. Everything after that runs as the service role:
 * the public page has no session, and the byrå's own reads go through RLS.
 *
 * A link acts as the person who sent it (the bank consent, the Skatteverket
 * deep link, the Kivra connection), as the bank signatory link does. So a link
 * opens only while that person still reaches the client for writing
 * (byra_task_clients_for): a member who left the byrå takes their links along.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { actingByraName } from '@/lib/attribution/acting-byra'
import { credentialUnread } from '@/lib/auth/credential-unread'
import { COMPANY_ADMIN_ROLES } from '@/lib/operations/access'
import { getBaseUrlForCompany } from '@/lib/email/brand-sender'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { orderSteps, type ClientLinkStep } from './steps'
import { clientLinkExpiresAt, clientLinkUrl, generateClientLinkToken, isClientLinkSecretFormat, sha256Hex } from './tokens'

export interface ClientLinkRow {
  id: string
  team_id: string
  company_id: string
  created_by: string
  steps: ClientLinkStep[]
  recipient_email: string | null
  note: string | null
  mail_sent_at: string | null
  expires_at: string
  opened_at: string | null
  revoked_at: string | null
  /** The hashes of the tokens the reminder mails carried: read by the service role only, empty from a member's session. */
  reminder_token_hashes: string[]
  reminders_sent: number
  last_reminded_at: string | null
  /** The person said on the link that they signed at Skatteverket. */
  skatteverket_confirmed_at: string | null
  finished_at: string | null
  created_at: string
}

/** The columns a member's session reads: the token hashes stay with the service role (column grants). */
export const CLIENT_LINK_COLUMNS =
  'id, team_id, company_id, created_by, steps, recipient_email, note, mail_sent_at, expires_at, opened_at, revoked_at, reminders_sent, last_reminded_at, skatteverket_confirmed_at, finished_at, created_at'

/** The same and the reminder tokens' hashes, for the service role's reads (the token routes, the hourly job). */
const CLIENT_LINK_SERVICE_COLUMNS =
  'id, team_id, company_id, created_by, steps, recipient_email, note, mail_sent_at, expires_at, opened_at, revoked_at, reminder_token_hashes, reminders_sent, last_reminded_at, skatteverket_confirmed_at, finished_at, created_at'

/** A row as PostgREST answers it, with its arrays in shape and the steps in page order. */
export function toClientLinkRow(raw: Record<string, unknown>): ClientLinkRow {
  const row = raw as unknown as ClientLinkRow
  return {
    ...row,
    steps: orderSteps(Array.isArray(row.steps) ? row.steps : []),
    reminder_token_hashes: Array.isArray(row.reminder_token_hashes) ? row.reminder_token_hashes : [],
  }
}

export interface CreateClientLinkInput {
  /**
   * The sender's own session, whose guard checks their reach and stamps them
   * as the sender; or, for the API door, the service role after the door has
   * checked the reach itself (byra_task_clients_for).
   */
  supabase: SupabaseClient
  /** The sender. A session's insert is stamped with auth.uid() whatever is sent. */
  createdBy: string
  service: SupabaseClient
  teamId: string
  companyId: string
  steps: readonly ClientLinkStep[]
  recipientEmail: string | null
  note: string | null
  now?: number
}

export interface CreatedClientLink {
  link: ClientLinkRow
  /** The clear token. Only the URL and the mail carry it; never store or log it. */
  token: string
  url: string
}

/**
 * Make a link and end the company's earlier open ones: one link per company is
 * live, so a reminder, a status and the person's page always mean the newest.
 * The URL is on the company's brand (its byrå's domain when it has one).
 */
export async function createClientLink(input: CreateClientLinkInput): Promise<CreatedClientLink> {
  const { token, hash } = generateClientLinkToken()
  const now = input.now ?? Date.now()
  const { data, error } = await input.supabase
    .from('client_connect_links')
    .insert({
      team_id: input.teamId,
      company_id: input.companyId,
      created_by: input.createdBy,
      token_hash: hash,
      steps: orderSteps(input.steps),
      recipient_email: input.recipientEmail,
      note: input.note,
      expires_at: clientLinkExpiresAt(now),
    })
    .select(CLIENT_LINK_COLUMNS)
    .single()
  if (error || !data) throw error ?? new Error('client link insert returned no row')
  const link = toClientLinkRow(data as Record<string, unknown>)

  const { error: revokeError } = await input.service
    .from('client_connect_links')
    .update({ revoked_at: new Date(now).toISOString() })
    .eq('company_id', input.companyId)
    // Only the earlier ones: two links sent at the same moment must not end each other.
    .lt('created_at', link.created_at)
    .is('revoked_at', null)
    .is('finished_at', null)
  if (revokeError) throw revokeError

  const url = clientLinkUrl(await getBaseUrlForCompany(input.companyId), token)
  return { link, token, url }
}

export type ResolvedClientLink =
  | { ok: true; link: ClientLinkRow }
  | { ok: false; reason: 'malformed' | 'unknown' | 'expired' | 'revoked' | 'sender_left' }

/**
 * The link a token names, while it opens: not past its expiry, not ended by a
 * newer link, and its sender still reaches the client for writing. A finished
 * link still opens, on its done state.
 */
export async function resolveClientLinkToken(service: SupabaseClient, token: string, now: number = Date.now()): Promise<ResolvedClientLink> {
  if (!isClientLinkSecretFormat(token)) return { ok: false, reason: 'malformed' }
  const hash = sha256Hex(token)
  // The first mail's token, or one a reminder mail carried.
  let { data, error } = await service.from('client_connect_links').select(CLIENT_LINK_SERVICE_COLUMNS).eq('token_hash', hash).maybeSingle()
  if (!error && !data) {
    ;({ data, error } = await service
      .from('client_connect_links')
      .select(CLIENT_LINK_SERVICE_COLUMNS)
      .contains('reminder_token_hashes', [hash])
      .maybeSingle())
  }
  if (error) throw credentialUnread('The client connect link', error)
  if (!data) return { ok: false, reason: 'unknown' }
  const link = toClientLinkRow(data as Record<string, unknown>)
  if (link.revoked_at) return { ok: false, reason: 'revoked' }
  if (Date.parse(link.expires_at) <= now) return { ok: false, reason: 'expired' }
  if (!(await senderReachesClient(service, link))) return { ok: false, reason: 'sender_left' }
  return { ok: true, link }
}

/** Whether the sender still reaches the client company for writing (byra_task_clients_for). */
export async function senderReachesClient(service: SupabaseClient, link: Pick<ClientLinkRow, 'created_by' | 'team_id' | 'company_id'>): Promise<boolean> {
  const { data, error } = await service.rpc('byra_task_clients_for', { p_user_id: link.created_by, p_for_write: true })
  if (error) throw error
  return ((data ?? []) as Array<{ team_id: string; company_id: string }>).some(
    (pair) => pair.team_id === link.team_id && pair.company_id === link.company_id,
  )
}

/**
 * Whether the sender is an owner or admin of the client company: the bank and
 * Kivra steps connect an outside service to the company, which the app's own
 * doors leave to them (ADMIN_ONLY_STEPS). Asked when a step runs, not only
 * when the link was sent: a sender made a plain member loses those steps.
 */
export async function senderIsCompanyAdmin(service: SupabaseClient, link: Pick<ClientLinkRow, 'created_by' | 'company_id'>): Promise<boolean> {
  return isCompanyAdmin(service, link.company_id, link.created_by)
}

/**
 * Whether `userId` is an owner or admin of the company: the role gate the
 * app's own admin doors use. Throws when the role cannot be read, where
 * getCompanyRole answers that there is none: read as that, a sender who is an
 * owner lost the bank and Kivra steps, and with nothing left the link ended.
 */
export async function isCompanyAdmin(supabase: SupabaseClient, companyId: string, userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('company_members')
    .select('role')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw credentialUnread('The role in the company', error)
  const role = (data as { role: string } | null)?.role
  return role !== undefined && (COMPANY_ADMIN_ROLES as readonly string[]).includes(role)
}

/** Record the first time the link was opened. Best effort, never throws. */
export async function markClientLinkOpened(service: SupabaseClient, link: Pick<ClientLinkRow, 'id' | 'opened_at'>): Promise<void> {
  if (link.opened_at) return
  try {
    await service.from('client_connect_links').update({ opened_at: new Date().toISOString() }).eq('id', link.id).is('opened_at', null)
  } catch {
    // The page works without it; the byrå only sees "not opened yet" longer.
  }
}

export interface ClientLinkDescription {
  companyName: string
  /** The byrå's name, or the company's own when the sender is not in a byrå. */
  requester: string
}

/** Who the link is from and for which company, as the page and the mail name them. */
export async function describeClientLink(service: SupabaseClient, link: Pick<ClientLinkRow, 'company_id' | 'team_id' | 'created_by'>): Promise<ClientLinkDescription> {
  const { data } = await service.from('companies').select('name').eq('id', link.company_id).maybeSingle()
  const companyName = (data as { name?: string | null } | null)?.name?.trim() || 'Företaget'
  const requester = (await actingByraName(service, link.team_id, link.created_by)) ?? companyName
  return { companyName, requester }
}

/** The company's newest link that has not been ended by a newer one, or null. For the byrå's client list and the send dialog. */
export async function latestClientLinks(supabase: SupabaseClient, companyIds: readonly string[]): Promise<Map<string, ClientLinkRow>> {
  const latest = new Map<string, ClientLinkRow>()
  if (companyIds.length === 0) return latest
  const read = await readInSlices<Record<string, unknown>>([...companyIds], async (slice) => ({
    data: await fetchAllRows<Record<string, unknown>>(({ from, to }) =>
      supabase
        .from('client_connect_links')
        .select(CLIENT_LINK_COLUMNS)
        .in('company_id', slice)
        .is('revoked_at', null)
        .order('created_at', { ascending: false })
        .order('id')
        .range(from, to),
    ),
    error: null,
  }))
  if (read.error) throw new Error(`client links read failed: ${read.error.message}`)
  const rows = read.data.map(toClientLinkRow).sort((a, b) => b.created_at.localeCompare(a.created_at))
  for (const row of rows) {
    if (!latest.has(row.company_id)) latest.set(row.company_id, row)
  }
  return latest
}

/**
 * The links still open: not ended by a newer link, not finished, not expired.
 * For the hourly job, which finishes the ones whose steps were all done and
 * reminds the mailed ones that wait.
 */
export async function listOpenLinks(service: SupabaseClient, now: number = Date.now()): Promise<ClientLinkRow[]> {
  const rows = await fetchAllRows<Record<string, unknown>>(({ from, to }) =>
    service
      .from('client_connect_links')
      .select(CLIENT_LINK_SERVICE_COLUMNS)
      .is('revoked_at', null)
      .is('finished_at', null)
      .gt('expires_at', new Date(now).toISOString())
      .order('id')
      .range(from, to),
  )
  return rows.map(toClientLinkRow)
}
