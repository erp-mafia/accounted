import { createServiceClient } from '@/lib/supabase/server'
import { NextResponse, type NextRequest } from 'next/server'
import { requireAuth } from '@/lib/auth/require-auth'
import { filterReachedCompanyIds, runsByra } from '@/lib/company/member-company-access'
import { reissueInvitation } from '@/lib/company/reissue-invitation'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('team/invite')

/**
 * Kept verbatim from the pre-unfreeze hardcoded 403: personal teams remain
 * uninvitable (WL-08), so their (theoretical) invitations stay untouchable.
 */
const PERSONAL_TEAM_MESSAGE = 'Teaminbjudningar är inaktiverade.'

interface InviteRow {
  id: string
  team_id: string
  email: string
  role: string
  status: string
  company_ids: string[] | null
  teams: { kind: string } | null
}

/**
 * Shared gate chain for acting on an existing invitation: it must exist, its
 * team must be kind='byra' (personal-team invitations are frozen surface),
 * and the caller must be owner/admin of that team. An admin limited to chosen
 * companies handles only invitations to companies they reach; any other is
 * not found for them, as it is not in their list. Returns the invitation row
 * or the error response to bubble.
 */
async function loadInviteForManagement(
  serviceClient: ReturnType<typeof createServiceClient>,
  inviteId: string,
  userId: string,
): Promise<{ invite: InviteRow } | { response: NextResponse }> {
  const { data: invitation } = await serviceClient
    .from('team_invitations')
    .select('id, team_id, email, role, status, company_ids, teams:team_id(kind)')
    .eq('id', inviteId)
    .maybeSingle()

  const invite = invitation as unknown as InviteRow | null

  if (!invite) {
    return { response: NextResponse.json({ error: 'Inbjudan hittades inte.' }, { status: 404 }) }
  }

  // Kind gate first: personal-team invitations are frozen surface, byrå only.
  if (invite.teams?.kind !== 'byra') {
    return { response: NextResponse.json({ error: PERSONAL_TEAM_MESSAGE }, { status: 403 }) }
  }

  // Role gate: the caller must be owner/admin of the invitation's team.
  const { data: membership } = await serviceClient
    .from('team_members')
    .select('role, all_companies')
    .eq('team_id', invite.team_id)
    .eq('user_id', userId)
    .maybeSingle()

  const caller = membership as { role: string; all_companies: boolean | null } | null
  if (!caller || !['owner', 'admin'].includes(caller.role)) {
    return { response: NextResponse.json({ error: 'Behörighet saknas.' }, { status: 403 }) }
  }

  if (!runsByra(caller)) {
    const granted = invite.company_ids ?? []
    const reached = await filterReachedCompanyIds(serviceClient, userId, granted)
    if (granted.length === 0 || reached.length !== granted.length) {
      return { response: NextResponse.json({ error: 'Inbjudan hittades inte.' }, { status: 404 }) }
    }
  }

  return { invite }
}

/**
 * POST /api/team/invite/[id]
 * Re-send a pending byrå-team invitation (WL-08 follow-up: a reported case
 * where the original mail never reached the invitee and the inviter had no
 * recovery path).
 *
 * Same gates as DELETE. Only pending invitations can be re-sent (an expired
 * pending one is revived: the token and expiry are re-issued in place by
 * lib/company/reissue-invitation.ts, shared with the invited person's own
 * request for a new link, which also invalidates any previously mailed link). The response mirrors POST
 * /api/team/invite so the client gets a fresh shareable inviteUrl regardless
 * of whether the mail went out.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { user, error } = await requireAuth()
  if (error) return error

  const { id } = await params
  const serviceClient = createServiceClient()

  const loaded = await loadInviteForManagement(serviceClient, id, user.id)
  if ('response' in loaded) return loaded.response
  const { invite } = loaded

  if (invite.status !== 'pending') {
    return NextResponse.json({ error: 'Inbjudan har redan använts.' }, { status: 409 })
  }

  const reissued = await reissueInvitation(
    serviceClient,
    { kind: 'team', id: invite.id, teamId: invite.team_id, email: invite.email },
    { who: 'inviter', userId: user.id, email: user.email || '' },
    log,
  )
  if (reissued.status === 'error') {
    log.error('team invitation resend failed', reissued.error)
    return NextResponse.json({ error: 'Kunde inte skicka om inbjudan.' }, { status: 500 })
  }
  const { inviteUrl, emailSent, expiresAt } = reissued

  return NextResponse.json({
    data: {
      id: invite.id,
      teamId: invite.team_id,
      email: invite.email,
      role: invite.role,
      status: 'pending',
      expires_at: expiresAt.toISOString(),
      email_sent: emailSent,
      // Always returned so the inviter can share the link directly when the
      // mail did not go out (or never arrives).
      inviteUrl,
    },
  })
}

/**
 * DELETE /api/team/invite/[id]
 * Revoke a pending byrå-team invitation (WL-08 invite unfreeze).
 *
 * Same gates as POST /api/team/invite: the invitation's team must be
 * kind='byra' and the caller must be team owner or admin. Revocation is a
 * status flip (not a row delete) so the (team, email) unique pair keeps its
 * history and a later re-invite reuses the row.
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { user, error } = await requireAuth()
  if (error) return error

  const { id } = await params
  const serviceClient = createServiceClient()

  const loaded = await loadInviteForManagement(serviceClient, id, user.id)
  if ('response' in loaded) return loaded.response
  const { invite } = loaded

  if (invite.status !== 'pending') {
    return NextResponse.json({ error: 'Inbjudan har redan använts.' }, { status: 409 })
  }

  const { error: revokeError } = await serviceClient
    .from('team_invitations')
    .update({ status: 'revoked' })
    .eq('id', invite.id)

  if (revokeError) {
    log.error('team invitation revoke failed', toError(revokeError))
    return NextResponse.json({ error: 'Kunde inte återkalla inbjudan.' }, { status: 500 })
  }

  return NextResponse.json({ data: { id: invite.id, status: 'revoked' } })
}
