import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { hashInviteToken } from '@/lib/auth/invite-tokens'
import { canInviteeAskForNewLink } from '@/lib/auth/invite-ttl'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { readLiveMembership } from '@/lib/company/company-access'
import { reissueInvitation, type InvitationToReissue } from '@/lib/company/reissue-invitation'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { getMultiUserState } from '@/lib/entitlements/multi-user'
import type { Logger } from '@/lib/logger'

/** The roles that may invite, in a company and in a byrå team alike. */
const INVITING_ROLES: readonly string[] = ['owner', 'admin']

/** Mails per invitation, both windows at once. */
const MAILS_PER_INVITATION = [
  { prefix: 'invitation:new-link:10m', maxRequests: 1, windowMs: 10 * 60 * 1000 },
  { prefix: 'invitation:new-link:day', maxRequests: 3, windowMs: 24 * 60 * 60 * 1000 },
] as const

/**
 * What came of a request, for the log only: the person who asked gets the same
 * answer whatever it was (POST /api/team/accept/new-link).
 */
export type InviteeNewLinkOutcome =
  | 'sent'
  | 'unknown_link'
  | 'not_renewable'
  | 'inviter_may_not_invite'
  | 'seats_frozen'
  | 'too_often'
  | 'changed_meanwhile'
  | 'not_sent'

interface InvitationRow {
  id: string
  email: string
  status: string
  expires_at: string
  invited_by: string
  invitee_asked_for_link_at: string | null
}

type CompanyInvitationRow = InvitationRow & { company_id: string; companies: { name: string } | null }
type TeamInvitationRow = InvitationRow & { team_id: string; teams: { kind: string } | null }

const ROW_COLUMNS = 'id, email, status, expires_at, invited_by, invitee_asked_for_link_at'

/**
 * The invited person asks for a new link to an invitation whose link ran out,
 * with that link as the only thing they hold. Nobody is signed in, so every
 * condition the inviter's re-send checks on the caller is checked here on the
 * person who sent the invitation:
 *
 * - the invitation is pending and its link ran out at most 30 days ago
 *   (canInviteeAskForNewLink);
 * - the inviter could still send it today: owner or admin of a company that is
 *   not archived, or of the byrå team;
 * - the company has a seat for another person, as for a re-send.
 *
 * The mail goes to the address on the invitation and nowhere else: holding an
 * old link is enough to have a new one sent to its rightful reader, never to
 * read it. A failed read throws, and the caller sends nothing.
 */
export async function sendNewLinkToInvitee(
  serviceClient: SupabaseClient,
  request: Request,
  token: string,
  log: Logger,
): Promise<InviteeNewLinkOutcome> {
  const tokenHash = hashInviteToken(token)

  const { data: companyRow, error: companyError } = await serviceClient
    .from('company_invitations')
    .select(`${ROW_COLUMNS}, company_id, companies:company_id(name)`)
    .eq('token_hash', tokenHash)
    .maybeSingle()
  if (companyError) throw companyError

  if (companyRow) {
    const invite = companyRow as unknown as CompanyInvitationRow
    if (!canInviteeAskForNewLink(invite)) return 'not_renewable'

    // Null for an archived company as for an inviter who has left.
    const inviter = await readLiveMembership(serviceClient, invite.invited_by, invite.company_id)
    if (!inviter || !INVITING_ROLES.includes(inviter.role)) return 'inviter_may_not_invite'

    const seats = await getMultiUserState(serviceClient, invite.company_id)
    if (seats.state === 'frozen') return 'seats_frozen'

    return mailNewLink(serviceClient, invite, tokenHash, log, {
      kind: 'company',
      id: invite.id,
      companyId: invite.company_id,
      companyName: invite.companies?.name,
      email: invite.email,
      appOrigin: await resolveRequestAppOrigin(request),
    })
  }

  const { data: teamRow, error: teamError } = await serviceClient
    .from('team_invitations')
    .select(`${ROW_COLUMNS}, team_id, teams:team_id(kind)`)
    .eq('token_hash', tokenHash)
    .maybeSingle()
  if (teamError) throw teamError

  // Invitations exist for byrå teams only, as in GET /api/team/accept.
  const invite = teamRow as unknown as TeamInvitationRow | null
  if (!invite || invite.teams?.kind !== 'byra') return 'unknown_link'
  if (!canInviteeAskForNewLink(invite)) return 'not_renewable'

  const { data: inviter, error: inviterError } = await serviceClient
    .from('team_members')
    .select('role')
    .eq('team_id', invite.team_id)
    .eq('user_id', invite.invited_by)
    .maybeSingle()
  if (inviterError) throw inviterError
  const inviterRole = (inviter as { role: string } | null)?.role
  if (!inviterRole || !INVITING_ROLES.includes(inviterRole)) return 'inviter_may_not_invite'

  return mailNewLink(serviceClient, invite, tokenHash, log, {
    kind: 'team',
    id: invite.id,
    teamId: invite.team_id,
    email: invite.email,
  })
}

async function mailNewLink(
  serviceClient: SupabaseClient,
  invite: InvitationRow,
  tokenHash: string,
  log: Logger,
  invitation: InvitationToReissue,
): Promise<InviteeNewLinkOutcome> {
  // checkRateLimit lets every request through where no limiter store is
  // configured. What holds everywhere is the conditional write in
  // reissueInvitation: a renewed link has its whole lifetime ahead, so the
  // invitation cannot be renewed again until that has run out too.
  for (const window of MAILS_PER_INVITATION) {
    const allowed = await checkRateLimit({ ...window, identifier: invitation.id })
    if (!allowed.ok) return 'too_often'
  }

  const { data: inviter, error: inviterError } = await serviceClient
    .from('profiles')
    .select('email')
    .eq('id', invite.invited_by)
    .maybeSingle()
  if (inviterError) throw inviterError

  const outcome = await reissueInvitation(
    serviceClient,
    invitation,
    {
      who: 'invitee',
      inviterEmail: (inviter as { email: string | null } | null)?.email ?? '',
      held: { tokenHash, expiresAt: invite.expires_at, askedAt: invite.invitee_asked_for_link_at },
    },
    log,
  )
  if (outcome.status === 'gone') return 'changed_meanwhile'
  if (outcome.status === 'error') {
    log.error('new invitation link asked for by the invited person was not sent', outcome.error, {
      kind: invitation.kind,
      invitationId: invitation.id,
    })
    return 'not_sent'
  }
  return 'sent'
}
