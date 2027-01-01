import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { chunk } from '@/lib/utils'

/**
 * Which client companies a person of a byrå team reaches (migrations
 * 20261028110000 and 20270101121334): every company of the team
 * (team_members.all_companies, the default), or only the chosen ones. An
 * owner always has every company. A member is limited by the people who run
 * the byrå, an admin by an owner.
 */

/**
 * Whether the person runs the byrå: its owner, or an admin who reaches every
 * client company. An admin limited to chosen companies runs those companies,
 * not the byrå: in what spans its clients (its people, billing, the whole
 * team's hours, its records of former clients) they count as a member, so no
 * page or route tells them about a client they are kept out of. The database
 * holds the same rule in user_is_team_admin() and byra_time_teams().
 */
export function runsByra(member: { role: string; all_companies: boolean | null }): boolean {
  return (member.role === 'owner' || member.role === 'admin') && member.all_companies === true
}

/** Upper bound on one choice; a byrå's whole client list fits well inside it. */
export const MAX_CHOSEN_COMPANIES = 1000

/** Max ids per PostgREST .in() filter (mirrors lib/worklist IN_CLAUSE_CHUNK). */
const IN_CLAUSE_CHUNK = 150

/**
 * The chosen companies in a request body: at least one, duplicates dropped.
 * Choosing no company is not a state; removing the member is.
 */
export const ChosenCompanyIdsSchema = z
  .array(z.string().uuid())
  .min(1)
  .max(MAX_CHOSEN_COMPANIES)
  .transform((ids) => [...new Set(ids)])

/** The route message when a chosen company is not one of the team's clients. */
export const COMPANIES_OUTSIDE_TEAM_MESSAGE = 'Ett eller flera bolag hör inte till byrån.'

/** The route message when someone tries to limit an owner. */
export const OWNERS_HAVE_ALL_COMPANIES_MESSAGE = 'Ägare når alltid alla bolag.'

/** The route message when someone who is not an owner changes what an admin reaches. */
export const OWNER_LIMITS_ADMINS_MESSAGE = 'Endast en ägare kan ändra vilka bolag en administratör når.'

/** The route message when a colleague who is not an owner invites a limited admin to one more company. */
export const OWNER_OPENS_COMPANIES_MESSAGE =
  'Personen når bara valda bolag i byrån. Endast en ägare av byrån kan ge tillgång till fler.'

/**
 * The ids that are non-archived client companies of the team, in input order.
 * Pass the service-role client: the question is the team's client list, not
 * what the caller's own RLS view happens to show.
 */
export async function filterTeamClientCompanyIds(
  serviceClient: SupabaseClient,
  teamId: string,
  companyIds: string[],
): Promise<string[]> {
  const found = new Set<string>()
  for (const ids of chunk(companyIds, IN_CLAUSE_CHUNK)) {
    const { data, error } = await serviceClient
      .from('companies')
      .select('id')
      .eq('team_id', teamId)
      .is('archived_at', null)
      .in('id', ids)
    if (error) throw error
    for (const row of (data ?? []) as { id: string }[]) found.add(row.id)
  }
  return companyIds.filter((id) => found.has(id))
}

/**
 * The team's client companies the person reaches and keeps the books of, in
 * input order. Asked where a limited admin chooses companies for somebody
 * else: the invited person gets the company role member, so a company the
 * admin only reads or invoices in is not theirs to hand on. Service-role
 * client, as above.
 */
export async function filterReachedCompanyIds(
  serviceClient: SupabaseClient,
  userId: string,
  companyIds: string[],
): Promise<string[]> {
  const reached = new Set<string>()
  for (const ids of chunk(companyIds, IN_CLAUSE_CHUNK)) {
    const { data, error } = await serviceClient
      .from('company_members')
      .select('company_id, role')
      .eq('user_id', userId)
      .in('company_id', ids)
    if (error) throw error
    for (const row of (data ?? []) as { company_id: string; role: string }[]) {
      if (isBookkeepingWriterRole(row.role)) reached.add(row.company_id)
    }
  }
  return companyIds.filter((id) => reached.has(id))
}

interface TeamReach {
  user_id: string
  role: string
  all_companies: boolean | null
}

async function readTeamReach(serviceClient: SupabaseClient, teamId: string, userIds: string[]): Promise<TeamReach[]> {
  const { data, error } = await serviceClient
    .from('team_members')
    .select('user_id, role, all_companies')
    .eq('team_id', teamId)
    .in('user_id', userIds)
  if (error) throw error
  return (data ?? []) as TeamReach[]
}

async function findUserIdByEmail(serviceClient: SupabaseClient, email: string): Promise<string | null> {
  const { data, error } = await serviceClient.from('profiles').select('id').eq('email', email).limit(1).maybeSingle()
  if (error) throw error
  return (data as { id: string } | null)?.id ?? null
}

function isLimitedAdmin(member: TeamReach | undefined): boolean {
  return member?.role === 'admin' && !runsByra(member)
}

/**
 * Whether an invitation to a company goes past what an owner of its byrå chose
 * for an admin: it takes a limited admin to one more company on the word of a
 * colleague who is not an owner, or comes from a limited admin who does not
 * reach the company. The customer's own people invite whom they like, and a
 * company without a byrå has no such limit. Asked when the invitation is sent,
 * by address, and again when it is accepted, since the limit may have come in
 * between. Service-role client, as above.
 */
export async function companyInvitationExceedsLimit(
  serviceClient: SupabaseClient,
  invitation: { companyId: string; senderId: string; invitee: { id: string } | { email: string } },
): Promise<boolean> {
  const { companyId, senderId, invitee } = invitation
  const { data, error } = await serviceClient
    .from('companies')
    .select('team_id, teams:team_id(kind)')
    .eq('id', companyId)
    .maybeSingle()
  if (error) throw error
  const company = data as unknown as { team_id: string | null; teams: { kind: string } | null } | null
  if (!company?.team_id || company.teams?.kind !== 'byra') return false

  const inviteeId = 'id' in invitee ? invitee.id : await findUserIdByEmail(serviceClient, invitee.email)
  const reach = await readTeamReach(serviceClient, company.team_id, inviteeId ? [senderId, inviteeId] : [senderId])
  const sender = reach.find((member) => member.user_id === senderId)
  const invited = reach.find((member) => member.user_id === inviteeId)
  if (isLimitedAdmin(invited) && sender && sender.role !== 'owner') return true
  return isLimitedAdmin(sender) && (await filterReachedCompanyIds(serviceClient, senderId, [companyId])).length === 0
}

/**
 * The same for an invitation to the byrå itself: a limited admin invites
 * members only, to companies they reach (companyIds null = every company).
 * POST /api/team/invite refuses more; asked again when it is accepted.
 */
export async function teamInvitationExceedsLimit(
  serviceClient: SupabaseClient,
  invitation: { teamId: string; senderId: string; companyIds: string[] | null },
): Promise<boolean> {
  const { teamId, senderId, companyIds } = invitation
  const [sender] = await readTeamReach(serviceClient, teamId, [senderId])
  if (!isLimitedAdmin(sender)) return false
  if (companyIds === null) return true
  return (await filterReachedCompanyIds(serviceClient, senderId, companyIds)).length !== companyIds.length
}
