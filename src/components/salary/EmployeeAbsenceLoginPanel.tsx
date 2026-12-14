'use client'

/**
 * Frånvarorapportering on the employee card: the employee's own login for
 * reporting absence (lib/salary/employee-logins.ts). The employer invites
 * the employee to the email on the card, sends a waiting invite again, or
 * ends the login. The help says how the employee signs in: with the invited
 * email, or with BankID where that is offered. The employee sees only their
 * own absence reports; what they report waits for approval in the payroll
 * calendar.
 */
import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DetailSection, DefEmpty, DefRow } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isBankIdEnabled } from '@/lib/auth/bankid-flags'
import { useFormat } from '@/lib/hooks/use-format'

type LoginState = 'none' | 'invited' | 'expired' | 'active'

interface LoginStatus {
  state: LoginState
  email: string | null
  invited_at: string | null
  expires_at: string | null
  accepted_at: string | null
  employee_email: string | null
  employee_active: boolean
}

export function EmployeeAbsenceLoginPanel({ employeeId, canWrite }: { employeeId: string; canWrite: boolean }) {
  const t = useTranslations('employee_absence')
  const locale = useLocale() as ErrorLocale
  const { formatDateLong } = useFormat()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [status, setStatus] = useState<LoginStatus | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [shareUrl, setShareUrl] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch(`/api/salary/employees/${employeeId}/absence-login`)
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: LoginStatus }
      setStatus(body.data)
    } catch {
      setLoadFailed(true)
    }
  }, [employeeId])

  useEffect(() => {
    void load()
  }, [load])

  const invite = async () => {
    setBusy(true)
    setActionError(null)
    setShareUrl(null)
    try {
      const res = await fetch(`/api/salary/employees/${employeeId}/absence-login`, { method: 'POST' })
      const body = (await res.json().catch(() => null)) as
        | { data?: { invite_url: string; email_sent: boolean } }
        | null
      if (!res.ok || !body?.data) {
        setActionError(getErrorMessage(body, { statusCode: res.status, locale }))
        return
      }
      if (!body.data.email_sent) setShareUrl(body.data.invite_url)
      await load()
    } finally {
      setBusy(false)
    }
  }

  const revoke = async () => {
    setActionError(null)
    await confirm(
      {
        title: status?.state === 'active' ? t('login_revoke_confirm_title') : t('login_withdraw_confirm_title'),
        description: t('login_revoke_confirm_body'),
        confirmLabel: status?.state === 'active' ? t('login_revoke') : t('login_withdraw'),
      },
      async () => {
        const res = await fetch(`/api/salary/employees/${employeeId}/absence-login`, { method: 'DELETE' })
        if (!res.ok) {
          const body = await res.json().catch(() => null)
          setActionError(getErrorMessage(body, { statusCode: res.status, locale }))
          return
        }
        setShareUrl(null)
        await load()
      },
    )
  }

  const kicker = t('login_title')
  const help = <HelpPopover>{isBankIdEnabled() ? t('login_help_bankid') : t('login_help')}</HelpPopover>

  if (loadFailed) {
    return (
      <DetailSection kicker={kicker} help={help}>
        <LoadError title={t('login_load_failed')} onRetry={() => void load()} />
      </DetailSection>
    )
  }
  if (!status) {
    return (
      <DetailSection kicker={kicker} help={help}>
        <LateReveal>
          <Skeleton className="h-9 w-full" />
        </LateReveal>
      </DetailSection>
    )
  }

  const email = status.email ?? status.employee_email
  const canInvite =
    canWrite && status.employee_active && status.state !== 'active' && status.employee_email !== null
  const stateText =
    status.state === 'active'
      ? t('login_state_active', { date: status.accepted_at ? formatDateLong(status.accepted_at) : '' })
      : status.state === 'invited'
        ? t('login_state_invited', { date: status.expires_at ? formatDateLong(status.expires_at) : '' })
        : status.state === 'expired'
          ? t('login_state_expired')
          : t('login_state_none')

  return (
    <DetailSection
      kicker={kicker}
      help={help}
      aside={
        canInvite ? (
          <Button type="button" variant="outline" className="-my-1" loading={busy} onClick={() => void invite()}>
            {status.state === 'none' ? t('login_invite') : t('login_resend')}
          </Button>
        ) : undefined
      }
    >
      <DefRow label={t('login_status_label')}>
        <span>{stateText}</span>
        {canWrite && status.state !== 'none' && (
          <>
            {' '}
            <Button type="button" variant="link" className="ml-2" onClick={() => void revoke()}>
              {status.state === 'active' ? t('login_revoke') : t('login_withdraw')}
            </Button>
          </>
        )}
      </DefRow>
      <DefRow label={t('login_email')}>
        {email ? <span data-ph-mask="">{email}</span> : <DefEmpty />}
      </DefRow>
      {!status.employee_active && status.state === 'none' && (
        <p className="py-2 text-sm text-muted-foreground">{t('login_employee_inactive')}</p>
      )}
      {status.employee_active && status.state === 'none' && !status.employee_email && (
        <p className="py-2 text-sm text-muted-foreground">{t('login_email_missing')}</p>
      )}
      {shareUrl && (
        <div className="py-2 text-sm">
          <p className="text-foreground">{t('login_not_sent')}</p>
          <p className="mt-1 break-all text-muted-foreground" data-ph-mask="">
            {shareUrl}
          </p>
        </div>
      )}
      {actionError && <p className="py-2 text-sm text-foreground">{actionError}</p>}
      <DestructiveConfirmDialog {...dialogProps} />
    </DetailSection>
  )
}
