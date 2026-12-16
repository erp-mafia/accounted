import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'
import { hashInviteToken } from '@/lib/auth/invite-tokens'
import { canInviteeAskForNewLink } from '@/lib/auth/invite-ttl'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { readLiveMembership } from '@/lib/company/company-access'
import { reissueInvitation, type InvitationToReissue } from '@/lib/company/reissue-invitation'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { getMultiUserState } from '@/lib/entitlements/multi-user'
import { toError } from '@/lib/errors/to-error'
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
  | 'failed'

interface InvitationRow {
  id: string
  email: string
  status: string
  expires_at: string
  invited_by: string
  invitee_asked_for_link_at: string | null
  inviter_link_expired_at: string | null
}

type CompanyInvitationRow = InvitationRow & { company_id: string; companies: { name: string } | null }
type TeamInvitationRow = InvitationRow & { team_id: string; teams: { kind: string } | null }
type FoundInvitation = { kind: 'company'; row: CompanyInvitationRow } | { kind: 'team'; row: TeamInvitationRow }

/**
 * The invited person asks for a new link to an invitation whose link ran out,
 * with that link as the only thing they hold. Nobody is signed in, so every
 * condition the inviter's re-send checks on the caller is checked here on the
 * person who sent the invitation:
 *
 * - the invitation is pending, its link ran out, and the last link the inviter
 *   sent did so at most 30 days ago (canInviteeAskForNewLink);
 * - the inviter could still send it today: owner or admin of a company that is
 *   not archived, or of the byrå team;
 * - the company has a seat for another person, as for a re-send.
 *
 * The mail goes to the address on the invitation and nowhere else: holding an
 * old link is enough to have a new one sent to its rightful reader, never to
 * read it. Anything that fails sends nothing. One log line says what came of
 * the request and for which invitation: kind and id, never the token or the
 * address.
 */
export async function sendNewLinkToInvitee(
  serviceClient: SupabaseClient,
  request: Request,
  token: string,
  log: Logger,
): Promise<InviteeNewLinkOutcome> {
  const tokenHash = hashInviteToken(token)
  let invitation: { kind?: 'company' | 'team'; invitationId?: string } = {}
  try {
    const found = await findInvitation(serviceClient, tokenHash)
    if (found) invitation = { kind: found.kind, invitationId: found.row.id }
    const outcome = found ? await renew(serviceClient, request, found, tokenHash, log) : 'unknown_link'
    log.info('invited person asked for a new link', { outcome, ...invitation })
    return outcome
  } catch (err) {
    log.error('invited person asked for a new link: nothing sent', toError(err), { outcome: 'failed', ...invitation })
    return 'failed'
  }
}

/** The invitation this link belongs to. Null when there is none, or it is to a team that is not a byrå. */
async function findInvitation(serviceClient: SupabaseClient, tokenHash: string): Promise<FoundInvitation | null> {
  const { data: companyRow, error: companyError } = await serviceClient
    .from('company_invitations')
    .select(
      'id, email, status, expires_at, invited_by, invitee_asked_for_link_at, inviter_link_expired_at, company_id, companies:company_id(name)',
    )
    .eq('token_hash', tokenHash)
    .maybeSingle()
  if (companyError) throw companyError
  if (companyRow) return { kind: 'company', row: companyRow as unknown as CompanyInvitationRow }

  const { data: teamRow, error: teamError } = await serviceClient
    .from('team_invitations')
    .select(
      'id, email, status, expires_at, invited_by, invitee_asked_for_link_at, inviter_link_expired_at, team_id, teams:team_id(kind)',
    )
    .eq('token_hash', tokenHash)
    .maybeSingle()
  if (teamError) throw teamError
  // Invitations exist for byrå teams only, as in GET /api/team/accept.
  const row = teamRow as unknown as TeamInvitationRow | null
  return row?.teams?.kind === 'byra' ? { kind: 'team', row } : null
}

async function renew(
  serviceClient: SupabaseClient,
  request: Request,
  found: FoundInvitation,
  tokenHash: string,
  log: Logger,
): Promise<InviteeNewLinkOutcome> {
  if (!canInviteeAskForNewLink(found.row)) return 'not_renewable'

  if (found.kind === 'company') {
    const { row } = found
    // Null for an archived company as for an inviter who has left.
    const inviter = await readLiveMembership(serviceClient, row.invited_by, row.company_id)
    if (!inviter || !INVITING_ROLES.includes(inviter.role)) return 'inviter_may_not_invite'

    const seats = await getMultiUserState(serviceClient, row.company_id)
    if (seats.state === 'frozen') return 'seats_frozen'

    return mailNewLink(serviceClient, row, tokenHash, log, {
      kind: 'company',
      id: row.id,
      companyId: row.company_id,
      companyName: row.companies?.name,
      email: row.email,
      appOrigin: await resolveRequestAppOrigin(request),
    })
  }

  const { row } = found
  const { data: inviter, error: inviterError } = await serviceClient
    .from('team_members')
    .select('role')
    .eq('team_id', row.team_id)
    .eq('user_id', row.invited_by)
    .maybeSingle()
  if (inviterError) throw inviterError
  const inviterRole = (inviter as { role: string } | null)?.role
  if (!inviterRole || !INVITING_ROLES.includes(inviterRole)) return 'inviter_may_not_invite'

  return mailNewLink(serviceClient, row, tokenHash, log, {
    kind: 'team',
    id: row.id,
    teamId: row.team_id,
    email: row.email,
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
      held: {
        tokenHash,
        expiresAt: invite.expires_at,
        askedAt: invite.invitee_asked_for_link_at,
        inviterLinkExpiredAt: invite.inviter_link_expired_at,
      },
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
