import { createServiceClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { generateInviteToken, getInviteExpiry } from '@/lib/auth/invite-tokens'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { getMultiUserState } from '@/lib/entitlements/multi-user'
import { sendCompanyInviteMail } from '@/lib/email/send-company-invite'
import { resolveRequestAppOrigin } from '@/lib/domains/trusted-app-origin'
import { readClientProfileChoice, storeClientProfile } from '@/lib/company/client-profile'
import { PROFILE_IDS } from '@/lib/modules/profiles'
import { GRANTABLE_COMPANY_ROLES } from '@/lib/company/member-roles'
import { companyInvitationExceedsLimit, OWNER_OPENS_COMPANIES_MESSAGE } from '@/lib/company/member-company-access'
import { toError } from '@/lib/errors/to-error'

const InviteSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.string().email('Ogiltig e-postadress.')),
  role: z.enum(GRANTABLE_COMPANY_ROLES).default('viewer'),
  /**
   * The client's profile (lib/modules/profiles.ts): required when the caller
   * is the byrå of this client company, refused from anyone else.
   */
  profile_id: z.enum(PROFILE_IDS).optional(),
})

/**
 * First local-part character + *** + domain, e.g. "j***@example.com".
 * Keeps invitee PII out of the log record while leaving enough to tell
 * WHICH invite failed. The logger's own redaction would otherwise replace
 * a raw address with [REDACTED_EMAIL] (lib/observability/redact.ts); the
 * masked form does not match that email pattern, so it survives intact.
 */
function maskEmail(email: string): string {
  const at = email.indexOf('@')
  if (at <= 0) return '***'
  return `${email[0]}***${email.slice(at)}`
}

/**
 * POST /api/company/members/invite
 * Invite a user to the current company (e.g., a client as viewer).
 * Only company owners and admins can invite.
 *
 * On a byrå's client company, the byrå's people must also pick the client's
 * profile (profile_id): it is stored on the company before the invitation,
 * so the client sees it on /invite/[token]. Anyone else sending profile_id
 * is refused; their invite is unchanged otherwise.
 *
 * The accept link (inviteUrl) is ALWAYS returned in the response, whether or
 * not the invitation email went out, so the inviter can share it directly.
 * This is the only place the raw link exists: tokens are stored hashed
 * (lib/auth/invite-tokens.ts), so a self-hosted operator without a mail
 * provider (#1710) or an inviter whose mail bounced would otherwise hold an
 * invitation nobody can accept. A lost or expired link is renewed with
 * POST /api/company/members/invite/[id] (re-send), which issues a fresh token.
 */
export const POST = withRouteContext(
  'company_members.invite',
  async (request, ctx) => {
    const { companyId, user, log } = ctx
    const serviceClient = await createServiceClient()

    // Check caller has permission (owner/admin: stricter than requireWrite)
    const { data: callerMembership } = await serviceClient
      .from('company_members')
      .select('role')
      .eq('company_id', companyId)
      .eq('user_id', user.id)
      .single()

    if (!callerMembership || !['owner', 'admin'].includes(callerMembership.role)) {
      return NextResponse.json({ error: 'Behörighet saknas.' }, { status: 403 })
    }

    // Multi-user seat gate: inviting more people requires the multi_user
    // capability (paid plan or trial). A company in its post-lapse grace
    // window may still invite (its people were promised 20 undisturbed
    // days); only the frozen state blocks. Same envelope shape as
    // capabilityBlockedResponse so the UI upsells consistently.
    const multiUserAccess = await getMultiUserState(serviceClient, companyId)
    if (multiUserAccess.state === 'frozen') {
      return NextResponse.json(
        {
          error: 'Med en betald plan kan du bjuda in fler personer.',
          error_en: 'Invite more people with a paid plan.',
          capability_blocked: true,
          capability: CAPABILITY.multi_user,
        },
        { status: 403 },
      )
    }

    const validation = await validateBody(request, InviteSchema, {
      log,
      operation: 'company_members.invite',
    })
    if (!validation.success) return validation.response
    const { email, role, profile_id: profileId } = validation.data

    // Profiles and Suggestions: a byrå inviting into its client company picks
    // the client's profile; nobody else may set one through an invite.
    const profileChoice = await readClientProfileChoice(serviceClient, companyId, user.id)
    if (profileChoice && !profileId) {
      return NextResponse.json({ error: 'Välj vilken profil kunden ska starta med.' }, { status: 400 })
    }
    if (!profileChoice && profileId) {
      return NextResponse.json({ error: 'Bara kundens byrå kan välja profil.' }, { status: 403 })
    }

    // Check if email is already a member of this company
    const { data: existingMembers } = await serviceClient
      .from('company_members')
      .select('id, user_id')
      .eq('company_id', companyId)

    if (existingMembers && existingMembers.length > 0) {
      const memberUserIds = existingMembers.map((m) => m.user_id)
      const { data: memberProfiles } = await serviceClient
        .from('profiles')
        .select('id, email')
        .in('id', memberUserIds)

      const alreadyMember = memberProfiles?.some(
        (p) => p.email?.toLowerCase() === email
      )
      if (alreadyMember) {
        return NextResponse.json({ error: 'Personen är redan medlem.' }, { status: 409 })
      }
    }

    // An admin the byrå's owner has limited to chosen companies reaches one
    // more through an owner, or the customer, not through a colleague.
    if (await companyInvitationExceedsLimit(serviceClient, { companyId, senderId: user.id, invitee: { email } })) {
      return NextResponse.json({ error: OWNER_OPENS_COMPANIES_MESSAGE }, { status: 403 })
    }

    // Check for an existing invitation. One that is still pending AND still
    // valid blocks a second send. A pending one whose link has run out does
    // not: with a 24 hour lifetime (lib/auth/invite-ttl.ts) inviting the same
    // address again is the natural next step, so it falls through to the
    // update below, which issues a fresh link in place like the re-send
    // button does.
    const { data: existingInvite } = await serviceClient
      .from('company_invitations')
      .select('id, status, expires_at')
      .eq('company_id', companyId)
      .eq('email', email)
      .single()

    const existingStillValid =
      existingInvite?.status === 'pending' &&
      typeof existingInvite.expires_at === 'string' &&
      new Date(existingInvite.expires_at) > new Date()
    if (existingStillValid) {
      return NextResponse.json({ error: 'En inbjudan har redan skickats till denna e-post.' }, { status: 409 })
    }

    // Get company name for the email
    const { data: company } = await serviceClient
      .from('companies')
      .select('name')
      .eq('id', companyId)
      .single()

    // Generate token
    const { token, hash } = generateInviteToken()
    const expiresAt = getInviteExpiry()

    // The request host is used only when it is the canonical app host or an
    // exact registered brand domain (brands table). A spoofed Host header
    // falls back to NEXT_PUBLIC_APP_URL, so neither the email nor GoTrue gets
    // an open redirect target.
    const appOrigin = await resolveRequestAppOrigin(request)

    // Self-hosted installations that turn public signup off in GoTrue
    // (disable_signup) set AUTH_SIGNUPS_DISABLED=true to mirror that config:
    // GoTrue offers no clean server-side read of the setting. Without this,
    // an invitee with no account is routed to /register, where
    // supabase.auth.signUp is rejected with "Signups not allowed for this
    // instance" and the invite dead-ends. Provision the account via the auth
    // admin invite API instead. Hosted keeps the flag unset: nothing in this
    // block runs and behavior is unchanged.
    const signupsDisabled = process.env.AUTH_SIGNUPS_DISABLED === 'true'
    let userProvisioned = false
    if (signupsDisabled) {
      const { data: emailExists, error: existsError } = await serviceClient.rpc(
        'check_email_exists',
        { email_to_check: email },
      )
      if (existsError) {
        // GoTrue is the authority: attempt provisioning anyway and let a
        // duplicate surface there instead of silently skipping the invitee.
        log.warn('check_email_exists failed; attempting provisioning anyway', {
          message: existsError.message,
        })
      }

      if (!emailExists) {
        // Provision BEFORE the invitation row is written: a failure here
        // leaves nothing half-created behind, so the admin can retry cleanly
        // after fixing the cause (typically GoTrue SMTP configuration).
        // The redirect lands the invitee back on the invite page with a
        // session; /auth/callback routes type=invite verifications to the
        // set-password surface first.
        const { error: provisionError } = await serviceClient.auth.admin.inviteUserByEmail(
          email,
          { redirectTo: `${appOrigin}/invite/${token}` },
        )

        if (provisionError) {
          const alreadyRegistered =
            provisionError.code === 'email_exists' ||
            /already been registered/i.test(provisionError.message)
          if (!alreadyRegistered) {
            // Never report a silently-successful invite when the invitee
            // cannot actually get an account.
            log.error('invitee auth provisioning failed', new Error(provisionError.message), {
              to: maskEmail(email),
            })
            return NextResponse.json(
              { error: getErrorMessage(provisionError, { context: 'auth', statusCode: 502 }) },
              { status: 502 },
            )
          }
          // The account exists after all (stale check_email_exists answer):
          // proceed exactly as for an existing user.
        } else {
          userProvisioned = true
        }
      }
    }

    // The byrå's profile pick, stored before the invitation exists so the
    // invite page shows what the byrå prepared. Unchanged picks write nothing.
    if (profileChoice && profileId && profileId !== profileChoice.current) {
      const { error: profileError } = await storeClientProfile(serviceClient, companyId, profileId)
      if (profileError) {
        log.error('client profile write failed', new Error(String((profileError as { message?: string }).message ?? profileError)))
        return NextResponse.json({ error: 'Kunde inte spara kundens profil.' }, { status: 500 })
      }
    }

    // Upsert invitation
    if (existingInvite) {
      const { error } = await serviceClient
        .from('company_invitations')
        .update({
          token_hash: hash,
          invited_by: user.id,
          status: 'pending',
          expires_at: expiresAt.toISOString(),
          // A link the inviter sends starts the invited person's 30 days over (lib/auth/invite-ttl.ts).
          invitee_asked_for_link_at: null,
          inviter_link_expired_at: null,
          role,
        })
        .eq('id', existingInvite.id)

      if (error) {
        log.error('invitation reissue failed', toError(error))
        return NextResponse.json({ error: 'Kunde inte skapa inbjudan.' }, { status: 500 })
      }
    } else {
      const { error } = await serviceClient
        .from('company_invitations')
        .insert({
          company_id: companyId,
          email,
          role,
          token_hash: hash,
          invited_by: user.id,
          status: 'pending',
          expires_at: expiresAt.toISOString(),
        })

      if (error) {
        log.error('invitation insert failed', toError(error))
        return NextResponse.json({ error: 'Kunde inte skapa inbjudan.' }, { status: 500 })
      }
    }

    // Send email. email_sent is surfaced in the response so the UI can tell
    // the user when the invitation exists but the mail never went out:
    // previously a send failure was invisible (invite looked sent). Brand
    // mail (WL-13) and the link base live in the helper shared with re-send.
    const { inviteUrl, emailSent } = await sendCompanyInviteMail({
      companyId,
      companyName: company?.name,
      email,
      inviterEmail: user.email || '',
      token,
      appOrigin,
      log,
    })

    return NextResponse.json({
      data: {
        email,
        status: 'pending',
        email_sent: emailSent,
        user_provisioned: userProvisioned,
        // The accept link is always returned so the inviter can share it
        // directly, e.g. when the mail bounced or no mail provider is
        // configured (self-hosted without Resend). Same contract as
        // POST /api/team/invite.
        inviteUrl,
      },
    })
  },
  { requireWrite: true },
)
