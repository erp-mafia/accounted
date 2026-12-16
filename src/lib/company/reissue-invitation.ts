import type { SupabaseClient } from '@supabase/supabase-js'
import { generateInviteToken, getInviteExpiry } from '@/lib/auth/invite-tokens'
import { sendCompanyInviteMail } from '@/lib/email/send-company-invite'
import { sendTeamInviteMail } from '@/lib/email/send-team-invite'
import { toError } from '@/lib/errors/to-error'
import type { Logger } from '@/lib/logger'

/** A pending invitation that is to get a new link, as its mail needs it. */
export type InvitationToReissue =
  | {
      kind: 'company'
      id: string
      companyId: string
      companyName: string | null | undefined
      email: string
      /** The validated origin the link points at when the company has no brand. */
      appOrigin: string
    }
  | { kind: 'team'; id: string; teamId: string; email: string }

/** The inviter sends it again: they become the one who invited. */
interface AskedByInviter {
  who: 'inviter'
  userId: string
  email: string
}

/** The invited person asked for it themselves. */
interface AskedByInvitee {
  who: 'invitee'
  /** Whose invitation it still is: `invited_by` does not change, and the mail names them. */
  inviterEmail: string
  /** The row as it was read: the only link this may replace. */
  held: { tokenHash: string; expiresAt: string; askedAt: string | null; inviterLinkExpiredAt: string | null }
}

type ReissueOutcome =
  | { status: 'reissued'; inviteUrl: string; emailSent: boolean; expiresAt: Date }
  | { status: 'error'; error: Error }

/** The invitation was accepted, revoked or re-issued since it was read. Nothing was sent. */
type InvitationGone = { status: 'gone' }

/**
 * Put a new link on a pending invitation and mail it to the address the
 * invitation already holds: the one way a company or byrå-team invitation is
 * re-sent. The inviter's re-send (POST /api/company/members/invite/[id] and
 * POST /api/team/invite/[id]) and the invited person's own request
 * (invitee-new-link.ts) both end here. The callers decide who may ask.
 *
 * The token and the expiry are replaced in place, so the previous link stops
 * working at that moment, and the new one lives as long as any other.
 *
 * The invited person's request differs in two ways, since nobody is signed in:
 * - It is one conditional UPDATE: it replaces the link that was read, and only
 *   while the invitation is pending. Of two requests with the same link one
 *   finds the row, so one mail goes out; and a link the inviter sent or
 *   revoked in between is left alone. As the new link has its whole lifetime
 *   ahead, the database itself allows one mail per lifetime.
 * - A link that could not be mailed is taken back. The inviter gets the link
 *   in the answer either way; the invited person gets it in the mail only, and
 *   would otherwise be left with neither link.
 */
export async function reissueInvitation(
  serviceClient: SupabaseClient,
  invitation: InvitationToReissue,
  askedBy: AskedByInviter,
  log: Logger,
): Promise<ReissueOutcome>
export async function reissueInvitation(
  serviceClient: SupabaseClient,
  invitation: InvitationToReissue,
  askedBy: AskedByInvitee,
  log: Logger,
): Promise<ReissueOutcome | InvitationGone>
export async function reissueInvitation(
  serviceClient: SupabaseClient,
  invitation: InvitationToReissue,
  askedBy: AskedByInviter | AskedByInvitee,
  log: Logger,
): Promise<ReissueOutcome | InvitationGone> {
  const table = invitation.kind === 'company' ? 'company_invitations' : 'team_invitations'
  const { token, hash } = generateInviteToken()
  const expiresAt = getInviteExpiry()

  if (askedBy.who === 'inviter') {
    const { error } = await serviceClient
      .from(table)
      .update({
        token_hash: hash,
        invited_by: askedBy.userId,
        expires_at: expiresAt.toISOString(),
        // Whatever the invited person asked for before is over, and their 30
        // days count from this link. The invite routes, which open an existing
        // invitation again, clear both too.
        invitee_asked_for_link_at: null,
        inviter_link_expired_at: null,
      })
      .eq('id', invitation.id)
      .eq(
        invitation.kind === 'company' ? 'company_id' : 'team_id',
        invitation.kind === 'company' ? invitation.companyId : invitation.teamId,
      )
    if (error) return { status: 'error', error: toError(error) }

    const mail = await mailInvitation(invitation, askedBy.email, token, log)
    return { status: 'reissued', ...mail, expiresAt }
  }

  const { held } = askedBy
  const { data: replaced, error } = await serviceClient
    .from(table)
    .update({
      token_hash: hash,
      expires_at: expiresAt.toISOString(),
      invitee_asked_for_link_at: new Date().toISOString(),
      // The first renewal keeps when the inviter's own link ran out; later ones leave it.
      inviter_link_expired_at: held.inviterLinkExpiredAt ?? held.expiresAt,
    })
    .eq('id', invitation.id)
    .eq('token_hash', held.tokenHash)
    .eq('status', 'pending')
    .select('id')
  if (error) return { status: 'error', error: toError(error) }
  if (!replaced || replaced.length === 0) return { status: 'gone' }

  let failure: Error | null = null
  try {
    const mail = await mailInvitation(invitation, askedBy.inviterEmail, token, log)
    if (mail.emailSent) return { status: 'reissued', ...mail, expiresAt }
  } catch (err) {
    failure = toError(err)
  }

  const { error: takeBackError } = await serviceClient
    .from(table)
    .update({
      token_hash: held.tokenHash,
      expires_at: held.expiresAt,
      invitee_asked_for_link_at: held.askedAt,
      inviter_link_expired_at: held.inviterLinkExpiredAt,
    })
    .eq('id', invitation.id)
    .eq('token_hash', hash)
    .eq('status', 'pending')
  if (takeBackError) {
    // The old link is dead and no new one arrived: the inviter's re-send is the way on.
    log.error('unsent invitation link could not be taken back', toError(takeBackError), {
      kind: invitation.kind,
      invitationId: invitation.id,
    })
  }
  return { status: 'error', error: failure ?? new Error('the invitation mail was not sent') }
}

function mailInvitation(
  invitation: InvitationToReissue,
  inviterEmail: string,
  token: string,
  log: Logger,
): Promise<{ inviteUrl: string; emailSent: boolean }> {
  return invitation.kind === 'company'
    ? sendCompanyInviteMail({
        companyId: invitation.companyId,
        companyName: invitation.companyName,
        email: invitation.email,
        inviterEmail,
        token,
        appOrigin: invitation.appOrigin,
        log,
      })
    : sendTeamInviteMail({
        teamId: invitation.teamId,
        email: invitation.email,
        inviterEmail,
        token,
      })
}
