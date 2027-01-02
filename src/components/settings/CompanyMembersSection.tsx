'use client'

import { useState, useEffect, useCallback } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { SettingsListSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { CreateDrawer } from '@/components/ui/create-drawer'
import { HelpPopover } from '@/components/ui/help-popover'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SettingsGroup, SettingsRowNote, SettingsSelect } from '@/components/settings/SettingsRows'
import { ROLE_TRIGGER_CLASS } from '@/components/settings/TeamPanel'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SettingsTopBarPortal, useSettingsTopBarSlots } from '@/components/settings/SettingsTopBar'
import { parseCompanyMembersPayload, type MembersByraReach, type MembersProfileChoice } from '@/components/settings/members-payload'
import { PACKAGES } from '@/lib/modules/packages'
import { PROFILES, isProfileId, latestProfile, packagesOffIn, type ProfileId } from '@/lib/modules/profiles'
import { isInviteExpired } from '@/components/settings/invite-expiry'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { GRANTABLE_COMPANY_ROLES } from '@/lib/company/member-roles'
import { cn } from '@/lib/utils'
import { useFormat } from '@/lib/hooks/use-format'
import { ArrowPathIcon, EnvelopeIcon, PlusIcon, TrashIcon } from '@/components/icons'

interface CompanyMemberItem {
  id: string
  user_id: string
  email: string
  role: string
  source: 'direct' | 'team'
  joined_at: string
  is_current_user: boolean
}

interface CompanyInvitation {
  id: string
  email: string
  role: string
  status: string
  expires_at: string
  created_at: string
  /** When the link in force was sent at the invited person's own request; null when the inviter sent it. */
  invitee_asked_for_link_at: string | null
}

/**
 * The shareable accept link from the latest invite or re-send response. Raw
 * tokens are never stored server-side (only their hash), so the link exists
 * exactly once: here, until the next navigation. Kept visible so a failed or
 * absent mail send (self-hosted without a mail provider, #1710) never
 * dead-ends the inviter. A lost link is renewed with the row's re-send action.
 * provisioned = GoTrue created the account and sent its own invite mail
 * (AUTH_SIGNUPS_DISABLED path), so email_sent=false is not a failure there.
 */
interface ShareableInvite {
  email: string
  url: string
  sent: boolean
  provisioned: boolean
}

/** RowFailure key of the invite share line (a member or invite row is keyed by its id). */
const SHARE_ROW = 'share'

export function CompanyMembersSection() {
  const t = useTranslations('settings_company')
  const locale = useLocale()
  const { formatDateLong } = useFormat()
  const errorLocale = locale as ErrorLocale
  const { toast } = useToast()
  const { company, showsEmployees } = useCompany()
  const router = useRouter()

  const roleLabels: Record<string, string> = {
    owner: t('members_role_owner'),
    admin: t('members_role_admin'),
    member: t('members_role_member'),
    viewer: t('members_role_viewer'),
    invoicer: t('members_role_invoicer'),
    attester: t('members_role_attester'),
  }
  const profileName = (id: ProfileId) => {
    const profile = latestProfile(id)
    return locale === 'en' ? profile.name : profile.nameSv
  }
  // One muted sentence under the pick: what the client will not see at first.
  const profileOffNote = (id: ProfileId) => {
    const off = packagesOffIn(latestProfile(id))
    if (off.length === 0) return t('members_invite_profile_all_on')
    const names = PACKAGES.filter((p) => off.includes(p.id)).map((p) => (locale === 'en' ? p.name : p.nameSv))
    return t('members_invite_profile_off', { packages: names.join(', ') })
  }

  // null = the roster is not known: still loading, or the read failed
  // (loadError). A failed read must never render an apparently member-less
  // company: a consultant looking at an empty list re-invites people who are
  // already members. EmptyState-like rendering is reserved for a confirmed
  // empty read.
  const [members, setMembers] = useState<CompanyMemberItem[] | null>(null)
  const [invitations, setInvitations] = useState<CompanyInvitation[] | null>(null)
  // detail === null: transient, so the line carries a retry. A detail sentence
  // means the user has to act (an expired session) and a retry cannot help.
  const [loadError, setLoadError] = useState<{ detail: string | null } | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteOpen, setInviteOpen] = useState(false)
  const topBar = useSettingsTopBarSlots()
  const [inviteRole, setInviteRole] = useState<string>('viewer')
  const [isSending, setIsSending] = useState(false)
  // Why the last invite was refused, in the drawer's footer beside the primary.
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [resendingId, setResendingId] = useState<string | null>(null)
  // A row action that failed says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // The member or invitation whose role change is on its way.
  // Every row whose role change is in flight: one shared id would re-enable a
  // row's picker when another row's request ends first.
  const [changingRoleIds, setChangingRoleIds] = useState<ReadonlySet<string>>(() => new Set())
  const [canInvite, setCanInvite] = useState(false)
  // Multi-user seat gate: true when inviting requires the paid plan
  // (multi_user frozen). The form is swapped for the upsell line; the POST's
  // own 403 stays the real enforcement.
  const [inviteRequiresUpgrade, setInviteRequiresUpgrade] = useState(false)
  const [shareInvite, setShareInvite] = useState<ShareableInvite | null>(null)
  // The admin the owner is about to hand the company over to: the confirm
  // dialog is open while it is set.
  const [ownerTarget, setOwnerTarget] = useState<CompanyMemberItem | null>(null)
  // The byrå's profile pick for a client company (Profiles and Suggestions):
  // null for every other company, whose invite form is unchanged. The pick
  // starts at what the server preselects (the stored profile, else the one
  // derived from the legal form, else Standard) and travels with the invite.
  const [profileChoice, setProfileChoice] = useState<MembersProfileChoice | null>(null)
  // A byrå's client: how many of the byrå's own connections also reach the company.
  const [byraReach, setByraReach] = useState<MembersByraReach | null>(null)
  const [inviteProfile, setInviteProfile] = useState<ProfileId | null>(null)

  const fetchMembers = useCallback(async () => {
    setLoadError(null)
    try {
      const res = await fetch('/api/company/members')
      if (!res.ok) {
        // Not-JSON bodies (an HTML error page, an empty 502) leave null, and
        // getErrorMessage falls back to the status map.
        const body = await res.json().catch(() => null)
        const sessionGone = res.status === 401 || res.status === 403
        setMembers(null)
        setInvitations(null)
        setCanInvite(false)
        setLoadError({
          detail: sessionGone
            ? getErrorMessage(body, { statusCode: res.status, locale: errorLocale })
            : null,
        })
        return
      }
      // A 200 whose body will not parse throws into the catch below; a 200
      // without the roster lists is a failed read too. Neither may become a
      // fabricated empty member list.
      const parsed = parseCompanyMembersPayload<CompanyMemberItem, CompanyInvitation>(
        await res.json(),
      )
      if (parsed === null) {
        setMembers(null)
        setInvitations(null)
        setCanInvite(false)
        setLoadError({ detail: null })
        return
      }
      setMembers(parsed.members)
      setInvitations(parsed.invitations)
      setCanInvite(parsed.canInvite)
      setInviteRequiresUpgrade(parsed.inviteRequiresUpgrade)
      setProfileChoice(parsed.profileChoice)
      setInviteProfile(parsed.profileChoice?.preselected ?? null)
      setByraReach(parsed.byraReach)
    } catch {
      setMembers(null)
      setInvitations(null)
      setCanInvite(false)
      setLoadError({ detail: null })
    }
  }, [errorLocale])

  useEffect(() => {
    void fetchMembers()
  }, [fetchMembers, reloadKey])

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault()
    const email = inviteEmail.trim().toLowerCase()
    if (!email) return

    setIsSending(true)
    setInviteError(null)
    try {
      const res = await fetch('/api/company/members/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          role: inviteRole,
          ...(profileChoice && inviteProfile ? { profile_id: inviteProfile } : {}),
        }),
      })
      const data = await res.json().catch(() => null)

      if (!res.ok) {
        setInviteError(
          getErrorMessage(data, { statusCode: res.status, locale: errorLocale, fallback: t('members_invite_failed') }),
        )
        return
      }

      const payload = (
        data as {
          data?: { email_sent?: boolean; user_provisioned?: boolean; inviteUrl?: string }
        } | null
      )?.data
      const sent = payload?.email_sent !== false
      const provisioned = payload?.user_provisioned === true
      // Persist the shareable link next to the pending list: a failed or
      // skipped send leaves the invitation valid, and the toast alone is too
      // easy to miss, so the recovery path stays visible on the page.
      if (payload?.inviteUrl) {
        setShareInvite({ email, url: payload.inviteUrl, sent, provisioned })
      }
      // The title must not claim a send that never happened (self-hosted
      // without a mail provider): 'created' when nothing was mailed.
      toast({
        title: sent || provisioned ? t('members_invite_sent_title') : t('members_invite_created_title'),
        description:
          sent || provisioned
            ? t('members_invite_sent_description', { email })
            : t('members_invite_mail_not_sent'),
      })
      setInviteEmail('')
      setInviteRole('viewer')
      setInviteOpen(false)
      fetchMembers()
    } catch (err) {
      setInviteError(getErrorMessage(err, { locale: errorLocale, fallback: t('members_invite_failed') }))
    } finally {
      setIsSending(false)
    }
  }

  const handleCopyInviteLink = async (url: string) => {
    clearRowFailure()
    try {
      await navigator.clipboard.writeText(url)
      toast({ title: t('members_invite_link_copied_toast') })
    } catch {
      // The browser refused the clipboard: said under the share line, where the copy was pressed.
      failRow(SHARE_ROW, t('members_invite_link_copy_failed'))
    }
  }

  /** The failed action, with the server's reason after it when it gave one. */
  const failureLine = (title: string, data: unknown, statusCode: number): string => {
    const reason = getErrorMessage(data, { statusCode, locale: errorLocale, fallback: title })
    return reason === title ? title : `${title}: ${reason}`
  }

  const handleRemoveMember = async (memberId: string) => {
    clearRowFailure()
    setRemovingId(memberId)
    try {
      const res = await fetch(`/api/company/members/${memberId}`, { method: 'DELETE' })
      const data = await res.json().catch(() => null)

      if (!res.ok) {
        failRow(memberId, failureLine(t('members_remove_failed'), data, res.status))
        return
      }

      toast({ title: t('members_removed') })
      fetchMembers()
    } catch {
      failRow(memberId, t('members_remove_failed'))
    } finally {
      setRemovingId(null)
    }
  }

  const handleRevokeInvite = async (invite: CompanyInvitation) => {
    clearRowFailure()
    setRevokingId(invite.id)
    try {
      const res = await fetch(`/api/company/members/invite/${invite.id}`, { method: 'DELETE' })
      const data = await res.json().catch(() => null)

      if (!res.ok) {
        failRow(invite.id, failureLine(t('members_invite_revoke_failed'), data, res.status))
        return
      }

      // A revoked invitation's link is dead: never keep offering it.
      setShareInvite((current) => (current?.email === invite.email ? null : current))
      toast({ title: t('members_invite_revoked') })
      fetchMembers()
    } catch {
      failRow(invite.id, t('members_invite_revoke_failed'))
    } finally {
      setRevokingId(null)
    }
  }

  // Re-send issues a fresh token and expiry (reviving an expired invitation)
  // and mails it again; the previous link stops working.
  const handleResendInvite = async (invite: CompanyInvitation) => {
    clearRowFailure()
    setResendingId(invite.id)
    try {
      const res = await fetch(`/api/company/members/invite/${invite.id}`, { method: 'POST' })
      const data = await res.json().catch(() => null)

      if (!res.ok) {
        failRow(invite.id, failureLine(t('members_invite_resend_failed'), data, res.status))
        return
      }

      const payload = (
        data as { data?: { email_sent?: boolean; inviteUrl?: string } } | null
      )?.data
      const sent = payload?.email_sent !== false
      if (payload?.inviteUrl) {
        setShareInvite({ email: invite.email, url: payload.inviteUrl, sent, provisioned: false })
      }
      // Same rule as the first send: never claim a mail that did not go out.
      toast({
        title: sent ? t('members_invite_resent_title') : t('members_invite_renewed_title'),
        description: sent
          ? t('members_invite_sent_description', { email: invite.email })
          : t('members_invite_mail_not_sent'),
      })
      fetchMembers()
    } catch {
      failRow(invite.id, t('members_invite_resend_failed'))
    } finally {
      setResendingId(null)
    }
  }

  // A role change applies at once, like the team panel's: the row's select
  // shows the server's answer again after the refetch, also when refused.
  const handleRoleChange = async (target: { id: string; isInvite: boolean }, role: string) => {
    clearRowFailure()
    setChangingRoleIds((ids) => new Set(ids).add(target.id))
    try {
      const path = target.isInvite ? `/api/company/members/invite/${target.id}` : `/api/company/members/${target.id}`
      const res = await fetch(path, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        failRow(target.id, failureLine(t('members_role_change_failed'), data, res.status))
        return
      }
      toast({ title: t('members_role_changed') })
    } catch {
      failRow(target.id, t('members_role_change_failed'))
    } finally {
      setChangingRoleIds((ids) => {
        const next = new Set(ids)
        next.delete(target.id)
        return next
      })
      void fetchMembers()
    }
  }

  // The owner hands the company to an admin: the admin becomes the owner and
  // the caller an admin, in one step on the server. The layout's role is read
  // again so the rest of the app stops offering the owner's actions.
  const handleMakeOwner = async (member: CompanyMemberItem): Promise<string | null> => {
    try {
      const res = await fetch(`/api/company/members/${member.id}/owner`, { method: 'POST' })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        return failureLine(t('members_owner_transfer_failed'), data, res.status)
      }
      toast({ title: t('members_owner_transfer_done', { email: member.email }) })
      router.refresh()
      return null
    } catch {
      // fetch itself rejected (network): the confirm dialog stays open and
      // says the hand-over failed, so nothing is hidden from the user.
      return t('members_owner_transfer_failed')
    } finally {
      void fetchMembers()
    }
  }

  // The role as text, or, for those who manage members, a picker of the
  // roles an invitation can grant (never owner). Given onMakeOwner (the
  // owner looking at an admin's row), the picker also offers Ägare, which
  // asks before handing the company over.
  const roleCell = (
    target: { id: string; isInvite: boolean },
    role: string,
    email: string,
    editable: boolean,
    suffix?: React.ReactNode,
    onMakeOwner?: () => void,
  ) =>
    editable ? (
      <Select
        value={role}
        onValueChange={(value) => {
          if (value === 'owner') {
            onMakeOwner?.()
            return
          }
          void handleRoleChange(target, value)
        }}
        disabled={changingRoleIds.has(target.id) || [removingId, revokingId, resendingId].includes(target.id)}
      >
        <SelectTrigger
          className={cn(ROLE_TRIGGER_CLASS, 'text-xs text-muted-foreground hover:text-foreground')}
          aria-label={t('members_role_change_aria', { email })}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {GRANTABLE_COMPANY_ROLES.map((r) => (
            <SelectItem key={r} value={r}>{roleLabels[r]}</SelectItem>
          ))}
          {onMakeOwner && <SelectItem value="owner">{roleLabels.owner}</SelectItem>}
        </SelectContent>
      </Select>
    ) : (
      <span className="shrink-0 text-xs text-muted-foreground">
        {roleLabels[role] || role}
        {suffix}
      </span>
    )

  if (members === null || invitations === null) {
    return (
      <div>
        {/* Live region always mounted while the roster is unknown, so the
            failure is announced when it appears, not merely inserted. */}
        <div role="status" aria-live="polite" className="min-w-0 px-1">
          {loadError && (
            <AttnLine
              action={
                loadError.detail
                  ? undefined
                  : { label: t('members_load_retry'), onClick: () => setReloadKey((k) => k + 1) }
              }
            >
              {loadError.detail
                ? `${t('members_load_failed')} ${loadError.detail}`
                : t('members_load_failed')}
            </AttnLine>
          )}
        </div>
        {!loadError && (
          <SettingsListSkeleton lineClassName="h-8" />
        )}
      </div>
    )
  }

  const ownerEmail = members.find((m) => m.role === 'owner' && !m.is_current_user)?.email ?? null

  // The rows remove and the role picker apply to: never one's own, the
  // owner's, or a team-sourced one (its role follows the team role).
  const manageable = (member: CompanyMemberItem) =>
    canInvite && !member.is_current_user && member.role !== 'owner' && member.source !== 'team'
  // A member's role is changed by the owner only (an admin removes and
  // invites); a pending invitation's role by anyone who may invite.
  const callerIsOwner = members.some((m) => m.is_current_user && m.role === 'owner')

  // An employee who only reports their own time, absence and expenses has a
  // login of their own, free of seats and roles. Said where people look for it:
  // at the role, and where the paid plan stands in the way of an invite.
  const employeeLoginNote = showsEmployees && (
    <p className="text-xs leading-5 text-muted-foreground">
      {t('members_employee_login_note')}{' '}
      <Link href="/salary/employees" className="underline underline-offset-[3px] hover:text-foreground">
        {t('members_employee_login_cta')}
      </Link>
    </p>
  )

  const inviteButton = (
    <Button size={topBar ? 'toolbar' : 'default'} onClick={() => setInviteOpen(true)}>
      <PlusIcon className="h-4 w-4" aria-hidden />
      {t('members_invite_button')}
    </Button>
  )

  // On the settings page the top bar already names the section; the group heading would be a second title.
  return (
    <SettingsGroup wide label={topBar ? undefined : t('members_title')} help={topBar ? undefined : t('members_invite_description')}>
      {/* Member rows: flat hairline list, no cards. */}
      {members.map((member) => (
        <div
          key={member.id}
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b-hairline px-1 py-3"
        >
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted/60">
            <span className="text-xs font-medium text-muted-foreground">
              {member.email.charAt(0).toUpperCase()}
            </span>
          </div>
          <p className="min-w-0 flex-1 truncate text-sm">
            {member.email}
            {member.is_current_user && (
              <span className="ml-1 text-muted-foreground">{t('members_you')}</span>
            )}
          </p>
          {roleCell(
            { id: member.id, isInvite: false },
            member.role,
            member.email,
            callerIsOwner && manageable(member),
            member.source === 'team' && <> · {t('members_team_badge')}</>,
            // Ownership goes to a direct admin only; the database refuses the rest.
            member.role === 'admin' ? () => setOwnerTarget(member) : undefined,
          )}
          {manageable(member) && (
            <Button
              variant="ghost"
              size="icon"
              className="shrink-0 text-muted-foreground hover:text-destructive"
              aria-label={t('members_remove_aria')}
              onClick={() => handleRemoveMember(member.id)}
              loading={removingId === member.id}
            >
              {removingId !== member.id && <TrashIcon className="h-3.5 w-3.5" />}
            </Button>
          )}
          <RowFailure className="basis-full pl-11">{failureFor(member.id)}</RowFailure>
        </div>
      ))}

      {/* Pending invitations continue the same list, visually quieter. A
          pending row past its expiry is an expired invitation (the status
          only flips when someone tries the dead link), so the date is never
          shown as a future one. */}
      {invitations.map((inv) => (
        <div
          key={inv.id}
          className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b-hairline px-1 py-3"
        >
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-dashed border-border">
            <EnvelopeIcon className="h-3.5 w-3.5 text-muted-foreground" />
          </div>
          <p className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            {inv.email}
            <span className="ml-1 text-xs">
              ·{' '}
              {isInviteExpired(inv.expires_at)
                ? t('invitations_expired')
                : t('invitations_expires', { date: formatDateLong(inv.expires_at) })}
              {inv.invitee_asked_for_link_at && (
                <> · {t('invitations_asked_for_link', { date: formatDateLong(inv.invitee_asked_for_link_at) })}</>
              )}
            </span>
          </p>
          {roleCell({ id: inv.id, isInvite: true }, inv.role, inv.email, canInvite)}
          {/* Re-send is inviting again, so it follows the invite form's
              seat gate: hidden while the paid-plan upsell replaces the form. */}
          {canInvite && !inviteRequiresUpgrade && (
            <Button
              variant="ghost"
              size="icon"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t('members_resend_aria', { email: inv.email })}
              onClick={() => void handleResendInvite(inv)}
              disabled={revokingId === inv.id}
              loading={resendingId === inv.id}
            >
              {resendingId !== inv.id && <ArrowPathIcon className="h-3.5 w-3.5" />}
            </Button>
          )}
          {canInvite && (
            <Button
              variant="ghost"
              size="icon"
              className="shrink-0 text-muted-foreground hover:text-destructive"
              aria-label={t('members_revoke_aria')}
              onClick={() => handleRevokeInvite(inv)}
              disabled={resendingId === inv.id}
              loading={revokingId === inv.id}
            >
              {revokingId !== inv.id && <TrashIcon className="h-3.5 w-3.5" />}
            </Button>
          )}
          <RowFailure className="basis-full pl-11">{failureFor(inv.id)}</RowFailure>
        </div>
      ))}

      {/* Who else reaches the company: the byrå's own agents and keys, as a
          count under the list (never names or keys), with the way to the
          byrå's Åtkomst for its owners and admins. One quiet line. */}
      {byraReach && (
        <p className="px-1 pt-3 text-[13px] text-muted-foreground">
          {t('members_byra_reach', { byra: byraReach.byraName, count: byraReach.count })}
          {byraReach.accessHref && (
            <>
              {' '}
              <Link href={byraReach.accessHref} className="underline underline-offset-[3px] hover:text-foreground">
                {t('members_byra_reach_link')}
              </Link>
            </>
          )}
        </p>
      )}

      {/* Shareable accept link from the latest invite: one sentence, not a
          banner. A send that failed or was skipped (no mail provider) is the
          page's single attn line; a sent or GoTrue-provisioned invite is a
          quiet muted line with the same copy action, since the link is a
          legitimate share path either way. The live region stays mounted
          (empty until a link exists) so the line is announced when it
          appears, not merely inserted; same reason as the roster block. */}
      {canInvite && (
        <div className={shareInvite ? 'px-1 pt-3' : undefined} role="status" aria-live="polite">
          {shareInvite &&
            (shareInvite.sent || shareInvite.provisioned ? (
              <p className="text-xs leading-5 text-muted-foreground">
                {t('members_invite_link_sent', { email: shareInvite.email })}{' '}
                <button
                  type="button"
                  onClick={() => void handleCopyInviteLink(shareInvite.url)}
                  className="underline underline-offset-[3px] hover:text-foreground"
                >
                  {t('members_invite_link_copy_action')}
                </button>
              </p>
            ) : (
              <AttnLine
                action={{
                  label: t('members_invite_link_copy_action'),
                  onClick: () => void handleCopyInviteLink(shareInvite.url),
                }}
              >
                {t('members_invite_link_not_sent', { email: shareInvite.email })}
              </AttnLine>
            ))}
          {shareInvite && <RowFailure className="mt-1">{failureFor(SHARE_ROW)}</RowFailure>}
        </div>
      )}

      {/* Multi-user seat gate: no invite form without the paid plan. One
          muted sentence with the billing link, not a dead form. */}
      {canInvite && inviteRequiresUpgrade && (
        <div className="space-y-1.5 px-1 pt-3">
          <p className="text-xs leading-5 text-muted-foreground">
            {t('members_invite_upgrade')}{' '}
            <Link
              href="/settings/billing"
              className="underline underline-offset-[3px] hover:text-foreground"
            >
              {t('members_invite_upgrade_cta')}
            </Link>
          </p>
          {employeeLoginNote}
        </div>
      )}

      {/* Bjud in is the page's one primary, in the settings top bar; outside
          the settings layout it is the list's own last row. The form opens
          in a drawer over the list (V7 creation forms): same fields, same
          submit. */}
      {canInvite && !inviteRequiresUpgrade && (
        <>
          {topBar ? (
            <SettingsTopBarPortal slot="action">{inviteButton}</SettingsTopBarPortal>
          ) : (
            <div className="px-1 pt-3">{inviteButton}</div>
          )}
          <CreateDrawer
            open={inviteOpen}
            onOpenChange={(open) => {
              setInviteOpen(open)
              if (!open) setInviteError(null)
            }}
            title={t('members_invite_drawer_title')}
            formId="company-invite-form"
            submitLabel={t('members_invite_button')}
            submitting={isSending}
            error={inviteError}
          >
            <form id="company-invite-form" onSubmit={handleInvite} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="company-invite-email">{t('members_invite_email_label')}</Label>
                <Input
                  id="company-invite-email"
                  type="email"
                  placeholder={t('members_invite_email_placeholder')}
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  disabled={isSending}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="company-invite-role">{t('members_role_label')}</Label>
                <SettingsSelect
                  id="company-invite-role"
                  wrapperClassName="w-full"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value)}
                >
                  {GRANTABLE_COMPANY_ROLES.map((r) => (
                    <option key={r} value={r}>{roleLabels[r]}</option>
                  ))}
                </SettingsSelect>
                {inviteRole === 'invoicer' && <SettingsRowNote>{t('members_role_invoicer_note')}</SettingsRowNote>}
                {inviteRole === 'attester' && <SettingsRowNote>{t('members_role_attester_note')}</SettingsRowNote>}
                {employeeLoginNote}
              </div>
              {/* The byrå's client: the profile is part of the invitation, picked
                  here and shown to the client when the invitation opens. */}
              {profileChoice && inviteProfile && (
                <div className="space-y-1.5">
                  <span className="flex items-center gap-2">
                    <Label htmlFor="company-invite-profile">{t('members_invite_profile_label')}</Label>
                    <HelpPopover className="shrink-0">{t('members_invite_profile_help')}</HelpPopover>
                  </span>
                  <SettingsSelect
                    id="company-invite-profile"
                    wrapperClassName="w-full"
                    value={inviteProfile}
                    onChange={(e) => {
                      if (isProfileId(e.target.value)) setInviteProfile(e.target.value)
                    }}
                    disabled={isSending}
                  >
                    {PROFILES.map((p) => (
                      <option key={p.id} value={p.id}>
                        {profileName(p.id)}
                      </option>
                    ))}
                  </SettingsSelect>
                  <SettingsRowNote>{profileOffNote(inviteProfile)}</SettingsRowNote>
                </div>
              )}
            </form>
          </CreateDrawer>
        </>
      )}

      {/* A member who is not owner or admin sees no invite, remove or resend:
          one muted line says why, and who to ask when the owner is listed. */}
      {!canInvite && (
        <p className="px-1 pt-3 text-xs leading-5 text-muted-foreground">
          {ownerEmail
            ? t('members_manage_admins_only_owner', { owner: ownerEmail })
            : t('members_manage_admins_only')}
        </p>
      )}

      <p className="px-1 pt-3">
        <SettingsRowNote>
          {t('members_count', { count: members.length, companyName: company?.name ?? '' })}
        </SettingsRowNote>
      </p>

      <ConfirmDialog
        open={ownerTarget !== null}
        onOpenChange={(open) => {
          if (!open) setOwnerTarget(null)
        }}
        title={t('members_owner_transfer_title')}
        description={
          ownerTarget ? (
            <>
              {t('members_owner_transfer_description', {
                email: ownerTarget.email,
                companyName: company?.name ?? '',
              })}
              {/* Frozen (no multi-user plan, which is what inviteRequiresUpgrade
                  says for the owner): only the owner keeps access, so the
                  former owner loses the company at the hand-over. */}
              {inviteRequiresUpgrade && <> {t('members_owner_transfer_frozen')}</>}
            </>
          ) : undefined
        }
        confirmLabel={t('members_owner_transfer_confirm')}
        onConfirm={() => (ownerTarget ? handleMakeOwner(ownerTarget) : null)}
      />
    </SettingsGroup>
  )
}
