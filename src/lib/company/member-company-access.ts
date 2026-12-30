import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { chunk } from '@/lib/utils'

/**
 * Which client companies a person of a byrå team reaches (migrations
 * 20261028110000 and 20261230071257): every company of the team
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
