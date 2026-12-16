import type { SupabaseClient } from '@supabase/supabase-js'
import { toError } from '@/lib/errors/to-error'
import type { Logger } from '@/lib/logger'

/**
 * Revoke the pending invitations that would let a member back in where their
 * access is being taken away. Call it before the access goes, and leave the
 * access as it is when this answers an error.
 *
 * Somebody invited to a company may have come in another way, through the
 * byrå's team: their own invitation is then still pending, and the invited
 * person can renew its link themselves (invitee-new-link.ts). It is revoked
 * the way the inviter revokes one, on the invitation itself.
 *
 * - From a company: the pending invitation to that person's address there.
 * - From a byrå team: the pending invitation to the team, and to each client
 *   company they reach through the team.
 * - Limited to chosen companies of the team (`keepCompanyIds`): the pending
 *   invitation to each company they reach through the team and were not given.
 *   They stay in the team, so an invitation to it stays too.
 *
 * An invitation to a company they do not reach through the team has nothing to
 * do with the change and stays.
 *
 * Before, since the team's company memberships name those companies and go with
 * the access (remove_team_member_from_companies, set_team_member_companies).
 */
export async function revokeInvitationsOfRemovedMember(
  serviceClient: SupabaseClient,
  removed: { userId: string; from: { companyId: string } | { teamId: string; keepCompanyIds?: string[] } },
  log: Logger,
): Promise<{ error: Error | null }> {
  const { userId, from } = removed
  // profiles.email follows the sign-in address, the one an invitation must match.
  const { data: profile, error: profileError } = await serviceClient
    .from('profiles')
    .select('email')
    .eq('id', userId)
    .maybeSingle()
  if (profileError) return { error: toError(profileError) }
  // Invitations are stored in lower case by the invite routes.
  const email = (profile as { email: string | null } | null)?.email?.trim().toLowerCase()
  if (!email) return { error: null }

  if ('companyId' in from) {
    const { data, error } = await serviceClient
      .from('company_invitations')
      .update({ status: 'revoked' })
      .eq('company_id', from.companyId)
      .eq('email', email)
      .eq('status', 'pending')
      .select('id')
    if (error) return { error: toError(error) }
    logRevoked(log, 'company', data)
    return { error: null }
  }

  if (!from.keepCompanyIds) {
    const { data, error } = await serviceClient
      .from('team_invitations')
      .update({ status: 'revoked' })
      .eq('team_id', from.teamId)
      .eq('email', email)
      .eq('status', 'pending')
      .select('id')
    if (error) return { error: toError(error) }
    logRevoked(log, 'team', data)
  }

  const { data: open, error: openError } = await serviceClient
    .from('company_invitations')
    .select('id, company_id, companies!inner(team_id)')
    .eq('email', email)
    .eq('status', 'pending')
    .eq('companies.team_id', from.teamId)
  if (openError) return { error: toError(openError) }
  const kept = new Set(from.keepCompanyIds)
  const invitations = ((open ?? []) as unknown as { id: string; company_id: string }[]).filter(
    (invitation) => !kept.has(invitation.company_id),
  )
  if (invitations.length === 0) return { error: null }

  const { data: reached, error: reachedError } = await serviceClient
    .from('company_members')
    .select('company_id')
    .eq('user_id', userId)
    .eq('source', 'team')
    .in('company_id', invitations.map((invitation) => invitation.company_id))
  if (reachedError) return { error: toError(reachedError) }
  const reachedIds = new Set(((reached ?? []) as { company_id: string }[]).map((row) => row.company_id))
  const toRevoke = invitations.filter((invitation) => reachedIds.has(invitation.company_id))
  if (toRevoke.length === 0) return { error: null }

  const { data, error } = await serviceClient
    .from('company_invitations')
    .update({ status: 'revoked' })
    .in('id', toRevoke.map((invitation) => invitation.id))
    .eq('status', 'pending')
    .select('id')
  if (error) return { error: toError(error) }
  logRevoked(log, 'company', data)
  return { error: null }
}

function logRevoked(log: Logger, kind: 'company' | 'team', rows: unknown): void {
  const ids = ((rows ?? []) as { id: string }[]).map((row) => row.id)
  if (ids.length > 0) log.info('pending invitations revoked with the access', { kind, invitationIds: ids })
}
