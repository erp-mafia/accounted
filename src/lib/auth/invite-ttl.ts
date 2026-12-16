/**
 * How long a company or byrå-team invitation link is valid: the one
 * definition of the invitation lifetime.
 *
 * Everything that enforces or states the lifetime reads it from here:
 * `getInviteExpiry()` (lib/auth/invite-tokens.ts) stamps `expires_at` with it
 * on issue and on re-send, the invitation mails print it
 * (lib/email/invite-templates.ts), and the pre-auth invite cookie lives
 * exactly as long (app/invite/[token]/page.tsx, the auth callback).
 *
 * 24 hours, down from 7 days: an invitation link is an activation code, and
 * CASA 1.1.2 requires those to expire after a short period. An expired
 * invitation is not lost: the inviter re-sends it from the members list, or
 * the invited person asks for a new link on the expired page
 * (canInviteeAskForNewLink below). Both issue a fresh link with a fresh
 * expiry of the same length.
 *
 * This file imports nothing on purpose. The invite page is a client
 * component, and invite-tokens.ts imports Node's `crypto`, which must stay
 * out of the browser bundle.
 */
export const INVITE_TTL_HOURS = 24

/** The same lifetime in seconds: what a cookie `max-age` takes. */
export const INVITE_TTL_SECONDS = INVITE_TTL_HOURS * 60 * 60

/**
 * How long after the last link the inviter sent ran out the invitation can
 * still be renewed by the person it was sent to. After that only the inviter
 * can send a new one.
 */
export const INVITEE_NEW_LINK_WINDOW_DAYS = 30

/**
 * Whether the invited person may ask for a new link: the invitation is still
 * pending, its link has run out, and the last link the inviter sent ran out at
 * most INVITEE_NEW_LINK_WINDOW_DAYS ago. A renewal moves `expires_at` but not
 * `inviter_link_expired_at`, so asking again never extends the window; null
 * means the link in force is the inviter's own. GET /api/team/accept answers
 * it for the invite page, and the door that mails the link
 * (lib/company/invitee-new-link.ts) checks it again. A date that cannot be
 * read is a no.
 */
export function canInviteeAskForNewLink(
  invitation: { status: string; expires_at: string; inviter_link_expired_at: string | null },
  now: Date = new Date(),
): boolean {
  if (invitation.status !== 'pending') return false
  if (!(now.getTime() > new Date(invitation.expires_at).getTime())) return false
  const inviterLinkExpired = new Date(invitation.inviter_link_expired_at ?? invitation.expires_at).getTime()
  return now.getTime() - inviterLinkExpired <= INVITEE_NEW_LINK_WINDOW_DAYS * 24 * 60 * 60 * 1000
}
