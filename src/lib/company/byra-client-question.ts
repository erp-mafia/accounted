import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * The byrå to name when a user creates a company outside the byrå's own Nytt
 * klientbolag path: the onboarding journey's done screen asks whether the new
 * company is a client of that byrå (createCompanyFromOnboarding). A yes is the
 * client list's own take-in move (POST /api/clients/take-in): the creator owns
 * the company, so it moves into the byrå at once, the same end state as Ta in
 * befintligt bolag.
 *
 * Asked only of a user in exactly one byrå team who is its owner or admin,
 * the people who take companies in. A user in several byrå teams is not
 * asked: the take-in route and the client list serve one byrå per user (the
 * first membership), so there is no one byrå to offer. Null for everyone
 * else, and for a team without a name to put in the question. Runs on the
 * caller's session: the user reads their own team memberships.
 */
export async function byraForNewCompany(
  supabase: SupabaseClient,
  userId: string,
): Promise<{ teamId: string; teamName: string } | null> {
  const { data, error } = await supabase
    .from('team_members')
    .select('team_id, role, teams:team_id!inner(name, kind)')
    .eq('user_id', userId)
    .eq('teams.kind', 'byra')
  if (error) throw new Error(`byrå membership read failed: ${error.message}`)
  const rows = (data ?? []) as Array<{ team_id: string; role: string; teams: { name: string | null } | { name: string | null }[] | null }>
  if (rows.length !== 1) return null
  const [row] = rows
  if (row.role !== 'owner' && row.role !== 'admin') return null
  const team = Array.isArray(row.teams) ? row.teams[0] : row.teams
  const teamName = team?.name?.trim() ?? ''
  return teamName ? { teamId: row.team_id, teamName } : null
}
