import type { SupabaseClient } from '@supabase/supabase-js'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'

/**
 * The client's own people in a byrå's client company: its owners and admins
 * who are not on the byrå's team. They are the ones asked to pay the
 * company's own subscription. The byrå person who created the company is its
 * owner too (create_company_with_owner), so the team's members are left out
 * whatever their membership says. SERVICE client: memberships and addresses
 * of other people are not readable through RLS.
 */

type MemberRow = { company_id: string; user_id: string }

async function teamMemberIds(service: SupabaseClient, teamId: string): Promise<Set<string>> {
  const { data, error } = await service.from('team_members').select('user_id').eq('team_id', teamId)
  if (error) throw new Error(`team_members read failed: ${error.message}`)
  return new Set(((data ?? []) as Array<{ user_id: string }>).map((row) => row.user_id))
}

async function clientManagers(service: SupabaseClient, teamId: string, companyIds: readonly string[]): Promise<MemberRow[]> {
  const staff = await teamMemberIds(service, teamId)
  const rows: MemberRow[] = []
  for (const ids of chunk([...companyIds], ID_READ_CHUNK)) {
    const { data, error } = await service
      .from('company_members')
      .select('company_id, user_id')
      .in('company_id', ids)
      .in('role', ['owner', 'admin'])
    if (error) throw new Error(`company_members read failed: ${error.message}`)
    rows.push(...((data ?? []) as MemberRow[]).filter((row) => !staff.has(row.user_id)))
  }
  return rows
}

/** How many of the client's own owners and admins each company has. Throws on a failed read. */
export async function clientContactCounts(
  service: SupabaseClient,
  teamId: string,
  companyIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (companyIds.length === 0) return counts
  for (const row of await clientManagers(service, teamId, companyIds)) {
    counts.set(row.company_id, (counts.get(row.company_id) ?? 0) + 1)
  }
  return counts
}

/** The addresses of the client's own owners and admins, deleted accounts left out. Throws on a failed read. */
export async function clientContactEmails(service: SupabaseClient, teamId: string, companyId: string): Promise<string[]> {
  const userIds = [...new Set((await clientManagers(service, teamId, [companyId])).map((row) => row.user_id))]
  if (userIds.length === 0) return []
  const { data, error } = await service.from('profiles').select('id, email, deleted_at').in('id', userIds)
  if (error) throw new Error(`profiles read failed: ${error.message}`)
  const emails = new Set<string>()
  for (const profile of (data ?? []) as Array<{ email: string | null; deleted_at: string | null }>) {
    if (profile.deleted_at) continue
    const email = profile.email?.trim().toLowerCase()
    if (email) emails.add(email)
  }
  return [...emails]
}
