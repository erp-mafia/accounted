'use client'

import { useState, useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { StandaloneHeading, StandalonePage, StandaloneStack } from '@/components/standalone/StandalonePage'
import { Skeleton } from '@/components/ui/skeleton'
import { fetchSessionUser, reloadTo, signOut } from '@/lib/auth/session-client'
import { useToast } from '@/components/ui/use-toast'
import { getBranding } from '@/lib/branding/service'
import { INVITE_COOKIE_NAME } from '@/lib/auth/consume-invite-cookie'
import { INVITE_TTL_SECONDS } from '@/lib/auth/invite-ttl'
import { INVITE_TOKEN_HEADER } from '@/lib/auth/invite-token-header'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { inviteGoneReason, type InviteGoneReason } from '@/lib/auth/invite-gone'

const branding = getBranding()

/**
 * How long the pre-auth invite cookie lives, in seconds.
 *
 * This hop has to survive an email round-trip: an invitee who clicks "create
 * account" at 17:00 confirms the signup mail the next morning, and only then
 * lands back on a surface that can redeem the token. A one-hour cookie made
 * that acceptance impossible while the invitation itself was still `pending`
 * in the database, with no way for the invitee to recover: the cookie is the
 * only copy the browser holds.
 *
 * The value is the invitation lifetime itself, `INVITE_TTL_SECONDS` from
 * lib/auth/invite-ttl.ts (24 hours), which is what actually bounds the token:
 * `getInviteExpiry()` stamps `expires_at` that far out at issue time and POST
 * /api/team/accept rejects anything past it with 410. The constant lives in
 * an import-free module so this client component can read it; it used to be
 * restated here as a number. app/invite/[token]/__tests__/invite-cookie.test.ts
 * reads the real lifetime back out of `getInviteExpiry()` and fails if the
 * cookie and the invitation drift.
 *
 * A long-lived cookie does not widen authority. Every acceptance attempt is
 * re-authorized server-side by `requireAuth()` plus an email equality check
 * against the invitation, and the `status` transition is single-use, so a
 * surviving cookie confers nothing on its own. The cookie is written when the
 * invitee clicks, not when the invitation was issued, so it can outlast the
 * invitation by up to its own lifetime: the next attempt then gets a 410,
 * which `consumeInviteCookie()` classifies as `spent` and clears. Never set
 * this beyond the invitation lifetime: that would be lifetime the server
 * does not honour.
 */
const INVITE_COOKIE_MAX_AGE_SECONDS = INVITE_TTL_SECONDS

/**
 * The single construction site for the invite cookie. Three hops write it
 * (register, login, sign-out-and-retry) and each used to carry its own copy of
 * the string. They happened to still agree, but three literals is how a
 * lifetime drifts; one builder is what makes the max-age and the flags
 * provably identical across all three.
 *
 * Flags are unchanged from the original: path-scoped to the whole site so any
 * auth surface can read it, `samesite=lax` so it survives the top-level
 * navigation back from the confirmation mail without riding along on
 * cross-site subrequests, and `secure` whenever the page is on https. It is
 * deliberately not `httponly`: it is written from `document.cookie` and read
 * back by client-side auth surfaces.
 */
function buildInviteCookie(token: string, secureFlag: string): string {
  return `${INVITE_COOKIE_NAME}=${token}; path=/; max-age=${INVITE_COOKIE_MAX_AGE_SECONDS}; samesite=lax${secureFlag}`
}

interface InviteInfo {
  type: 'company'
  companyName?: string
  email: string
  expired: boolean
  /** The link ran out recently enough that the invited person may ask for a new one (lib/auth/invite-ttl.ts). */
  canAskForNewLink?: boolean
  alreadyHasAccount: boolean
  /**
   * The profile the client's byrå prepared for the company (Profiles and
   * Suggestions): set only when a member of the company's byrå sent the
   * invitation and picked one. The client makes no choice here.
   */
  preparedProfile?: { id: string; name: string; name_sv: string } | null
}

/**
 * What the page says for an invitation that can no longer be accepted, per
 * reason: the heading, the next step, and whether a login link helps (it does
 * only for someone who is not signed in).
 */
const GONE_COPY = {
  used: { title: 'used_title', body: 'used_description', loginLink: true },
  used_other_account: { title: 'used_title', body: 'used_other_account_description', loginLink: false },
  revoked: { title: 'revoked_title', body: 'revoked_description', loginLink: false },
  expired: { title: 'expired_title', body: 'expired_description', loginLink: false },
} as const satisfies Record<InviteGoneReason, { title: string; body: string; loginLink: boolean }>

export default function InvitePage() {
  const params = useParams()
  const router = useRouter()
  const { toast } = useToast()
  const t = useTranslations('invite')
  const locale = useLocale()
  const token = params.token as string

  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // The invitation could not be read right now: says nothing about whether it is valid.
  const [loadFailed, setLoadFailed] = useState(false)
  const [invite, setInvite] = useState<InviteInfo | null>(null)
  // The invitation is spent, withdrawn or expired (410 with a reason).
  const [gone, setGone] = useState<InviteGoneReason | null>(null)
  // The signed-in person already joined through this invitation: not an
  // error, they are sent into the app. Holds what they joined.
  const [joinedName, setJoinedName] = useState<string | null>(null)
  // Email of the currently signed-in user (if any). Used to short-circuit
  // the login redirect for users who are already authenticated.
  const [currentUserEmail, setCurrentUserEmail] = useState<string | null>(null)
  const [isJoining, setIsJoining] = useState(false)
  // A join that failed says so under the join button (RowFailure), never in a toast.
  const [joinFailure, setJoinFailure] = useState<string | null>(null)
  // The request for a new link to an expired invitation.
  const [newLink, setNewLink] = useState<'idle' | 'asking' | 'asked' | 'failed'>('idle')

  useEffect(() => {
    async function loadInvite() {
      try {
        // Load invite info and current session in parallel: the page needs
        // both to decide which CTA to render.
        const [inviteRes, sessionUser] = await Promise.all([
          // The token rides in a header, never in the request URL.
          fetch('/api/team/accept', { headers: { [INVITE_TOKEN_HEADER]: token }, cache: 'no-store' }),
          fetchSessionUser(),
        ])

        if (inviteRes.status >= 500) {
          setLoadFailed(true)
          return
        }
        const data = await inviteRes.json()
        if (!inviteRes.ok) {
          const reason = inviteGoneReason(data)
          if (reason) {
            setGone(reason)
            return
          }
          setError(getErrorMessage(data, { locale: locale as ErrorLocale, fallback: t('invalid_invite') }))
          return
        }

        if (data.data?.alreadyMember) {
          setJoinedName(data.data.companyName ?? '')
          return
        }

        setInvite(data.data)
        setCurrentUserEmail(sessionUser?.email ?? null)
      } catch {
        setLoadFailed(true)
      } finally {
        setIsLoading(false)
      }
    }
    loadInvite()
  }, [token, t])

  const secureCookieFlag = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; secure' : ''

  // True when the signed-in user's email matches the invite: in that case
  // we can accept the invite with a single click, no re-login required.
  const isLoggedInAsInvitee =
    !!currentUserEmail &&
    !!invite &&
    currentUserEmail.toLowerCase() === invite.email.toLowerCase()

  // True when someone is signed in but with a different email than the
  // invite is for. They need to sign out first.
  const isLoggedInAsOther =
    !!currentUserEmail && !!invite && !isLoggedInAsInvitee

  const handleAccept = () => {
    // Store invite token in cookie before redirecting to register
    document.cookie = buildInviteCookie(token, secureCookieFlag)
    router.push(`/register?invite=${encodeURIComponent(token)}`)
  }

  const handleAcceptExistingUser = () => {
    // Store invite token in cookie before redirecting to login
    document.cookie = buildInviteCookie(token, secureCookieFlag)
    router.push('/login')
  }

  // Already signed in as the invitee: accept directly, no login detour.
  // POST /api/team/accept handles the membership insert + sets the active
  // company; we then full-reload to '/' so middleware picks up the new
  // company context and the switcher shows it.
  const handleJoinNow = async () => {
    setJoinFailure(null)
    setIsJoining(true)
    try {
      const res = await fetch('/api/team/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const body = await res.json().catch(() => ({}))

      if (!res.ok) {
        setJoinFailure(`${t('join_failed_title')}: ${getErrorMessage(body, { locale: locale as ErrorLocale, fallback: t('unexpected_error') })}`)
        setIsJoining(false)
        return
      }

      toast({
        title: t('welcome_title'),
        description: invite?.companyName
          ? t('joined_named', { companyName: invite.companyName })
          : t('joined_generic'),
      })
      // Full reload so the middleware re-resolves company context from the
      // updated user_preferences.active_company_id.
      window.location.href = '/'
    } catch (err) {
      console.error('[invite] join failed:', err)
      setJoinFailure(`${t('join_failed_title')}: ${t('unexpected_error')}`)
      setIsJoining(false)
    }
  }

  // The answer never says whether a mail was sent, so neither does the page.
  // 'failed' is a request that did not reach the server.
  const handleAskForNewLink = async () => {
    setNewLink('asking')
    try {
      const res = await fetch('/api/team/accept/new-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      setNewLink(res.ok ? 'asked' : 'failed')
    } catch {
      setNewLink('failed')
    }
  }

  const handleSignOutAndRetry = async () => {
    await signOut()
    // Keep the invite cookie alive so the next login/register picks it up.
    document.cookie = buildInviteCookie(token, secureCookieFlag)
    // Full page load: nothing rendered for the previous session stays in memory.
    reloadTo(invite?.alreadyHasAccount ? '/login' : `/register?invite=${encodeURIComponent(token)}`)
  }

  // One card for every invitation that can no longer be accepted. A pending
  // invitation past its date (expired: true on a 200) reads the same as one
  // already marked expired.
  const goneCopy = gone ? GONE_COPY[gone] : invite?.expired ? GONE_COPY.expired : null
  const canAskForNewLink = !gone && !!invite?.expired && !!invite.canAskForNewLink

  // "Din byrå har förberett: <profil>", the same muted line in every card
  // that names the company.
  const prepared = invite?.preparedProfile
  const preparedLine = prepared ? (
    <p className="text-muted-foreground">
      {t('prepared_profile', { profile: locale === 'en' ? prepared.name : prepared.name_sv })}
    </p>
  ) : null

  if (isLoading) {
    return (
      <StandalonePage busy>
        <Skeleton className="h-7 w-56" />
        <StandaloneStack>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-11 w-full" />
        </StandaloneStack>
      </StandalonePage>
    )
  }

  // What the invitation is to: the company's name, then the sentences about it.
  const about = (name: string | null | undefined, lines: React.ReactNode) => (
    <div data-ph-mask="">
      <p className="text-[15px] font-medium leading-[22px] text-strong">{name}</p>
      <div className="mt-0.5 space-y-1 text-sm text-foreground">{lines}</div>
    </div>
  )

  return (
    // The standalone frame of the sign-in pages: what happened as the heading,
    // what to do next under it, one primary.
    <StandalonePage>
      <StandaloneHeading
        title={
          joinedName !== null
            ? t('header_already_member')
            : loadFailed
              ? t('load_failed')
              : error
                ? t('header_invalid')
                : goneCopy
                  ? t(goneCopy.title)
                  : t('header_invited')
        }
      />
      <StandaloneStack>
        {loadFailed ? (
          <>
            <p className="text-sm text-foreground">{t('load_failed_description')}</p>
            <Button size="lg" className="w-full" onClick={() => window.location.reload()}>
              {t('load_failed_retry')}
            </Button>
          </>
        ) : error ? (
          <>
            <p className="text-sm text-foreground">
              {error} {t('contact_inviter')}
            </p>
            <Button asChild variant="outline" size="lg" className="w-full">
              <Link href="/login">{t('go_to_login')}</Link>
            </Button>
          </>
        ) : joinedName !== null ? (
          // Already joined through this invitation: straight into the app.
          <>
            {about(joinedName, <p>{t('already_member_description')}</p>)}
            {/* Full page load, as after a join: the app resolves the company context afresh. */}
            <Button size="lg" className="w-full" onClick={() => reloadTo('/')}>
              {t('already_member_open', { appName: branding.appName })}
            </Button>
          </>
        ) : canAskForNewLink ? (
          // Expired a short while ago: the invited person gets a new link in
          // the mail the invitation was sent to, without the inviter.
          <>
            <div role="status" className="space-y-1 text-sm text-foreground">
              {newLink === 'asked' ? (
                <>
                  <p>{t('expired_new_link_sent')}</p>
                  <p className="text-muted-foreground">{t('expired_new_link_no_mail')}</p>
                </>
              ) : (
                <p>{t('expired_new_link_description')}</p>
              )}
            </div>
            {newLink === 'failed' && (
              <p role="alert" className="text-[13px] leading-5 text-destructive">
                {t('expired_new_link_failed')}
              </p>
            )}
            {newLink !== 'asked' && (
              <Button size="lg" className="w-full" onClick={handleAskForNewLink} loading={newLink === 'asking'}>
                {t('expired_new_link_button')}
              </Button>
            )}
          </>
        ) : goneCopy ? (
          <>
            <p className="text-sm text-foreground">{t(goneCopy.body)}</p>
            {goneCopy.loginLink && (
              <Button asChild variant="outline" size="lg" className="w-full">
                <Link href="/login">{t('go_to_login')}</Link>
              </Button>
            )}
          </>
        ) : isLoggedInAsInvitee ? (
          // Already signed in as the invitee: one-click join.
          // Prioritized over alreadyHasAccount to avoid the broken flow
          // where a false-negative from the email check would send a
          // logged-in user to /register, which middleware bounces to /.
          <>
            {about(
              invite.companyName,
              <>
                <p>{t('invited_to_company')}</p>
                <p>
                  {t.rich('logged_in_as', {
                    email: currentUserEmail ?? '',
                    strong: (chunks) => <strong className="font-medium">{chunks}</strong>,
                  })}
                </p>
                {preparedLine}
              </>,
            )}
            <Button size="lg" className="w-full" onClick={handleJoinNow} loading={isJoining}>
              {isJoining ? t('joining') : t('join_named', { companyName: invite.companyName ?? '' })}
            </Button>
            <RowFailure className="text-center">{joinFailure}</RowFailure>
          </>
        ) : isLoggedInAsOther ? (
          // Signed in as a different user: ask them to sign out first.
          <>
            {about(
              invite.companyName,
              <>
                <p>
                  {t.rich('wrong_account', {
                    invitedEmail: invite.email,
                    currentEmail: currentUserEmail ?? '',
                    strong: (chunks) => <strong className="font-medium">{chunks}</strong>,
                  })}
                </p>
                <p>{t('signout_then_login')}</p>
                {preparedLine}
              </>,
            )}
            <Button size="lg" className="w-full" onClick={handleSignOutAndRetry}>
              {t('signout_and_switch')}
            </Button>
          </>
        ) : invite?.alreadyHasAccount ? (
          // Not signed in: email has an existing account, bounce to login.
          <>
            {about(
              invite.companyName,
              <>
                <p>{t('invited_to_company')}</p>
                <p>
                  {t.rich('existing_account', {
                    email: invite.email,
                    appName: branding.appName.toLowerCase(),
                    strong: (chunks) => <strong className="font-medium">{chunks}</strong>,
                  })}
                </p>
                {preparedLine}
              </>,
            )}
            <Button size="lg" className="w-full" onClick={handleAcceptExistingUser}>
              {t('login_and_join')}
            </Button>
          </>
        ) : invite ? (
          // Not signed in, no existing account: register.
          <>
            {about(
              invite.companyName,
              <>
                <p>{t('invited_to_company')}</p>
                {preparedLine}
              </>,
            )}
            <Button size="lg" className="w-full" onClick={handleAccept}>
              {t('create_account_and_join')}
            </Button>
            <p className="text-xs text-muted-foreground">{t('terms_notice')}</p>
          </>
        ) : null}
      </StandaloneStack>
    </StandalonePage>
  )
}
