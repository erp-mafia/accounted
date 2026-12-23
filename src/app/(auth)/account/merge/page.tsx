'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Skeleton } from '@/components/ui/skeleton'
import {
  STANDALONE_LINK_CLASS,
  StandaloneFacts,
  StandaloneHeading,
  StandalonePage,
  StandaloneSmall,
  StandaloneStack,
} from '@/components/standalone/StandalonePage'
import { fetchSessionUser } from '@/lib/auth/session-client'
import { needsSecondStep, secondStepUrl } from '@/lib/auth/second-step'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import {
  ACCOUNT_MERGE_DONE_EMAIL_STORAGE_KEY,
  ACCOUNT_MERGE_PAGE,
  ACCOUNT_MERGE_TOKEN_HEADER,
  ACCOUNT_MERGE_TOKEN_STORAGE_KEY,
  type AccountMergePreview,
} from '@/lib/auth/account-merge-link'

const SETTINGS_ACCOUNT = '/settings/account'

type View =
  | { kind: 'loading' }
  | { kind: 'signed_out' }
  | { kind: 'no_link' }
  | { kind: 'refused'; message: string }
  | { kind: 'ready'; preview: AccountMergePreview }
  | { kind: 'already' }
  | { kind: 'merged'; fromEmail: string | null }
  | { kind: 'email_requested'; email: string }

function readStorage(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key)
  } catch {
    // Storage refused (a locked-down browser): read as no stored value, which
    // the page answers by asking for the link again.
    return null
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, value)
  } catch {
    // Storage refused: the page still works for this visit.
  }
}

/**
 * Merging another login into this one, opened from the mailed link
 * (/account/merge/<token> keeps the token for the tab and lands here). Shows
 * what moves before anything happens; one button merges. Afterwards it offers
 * the merged login's address as this login's sign-in address, which is what
 * the person set out to do in Settings, with a quiet way to keep the current one.
 */
export default function AccountMergePage() {
  const t = useTranslations('account_merge')
  const tRoles = useTranslations('settings_company')
  const tTeamRoles = useTranslations('settings_team_panel')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [currentEmail, setCurrentEmail] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    ;(async () => {
      const user = await fetchSessionUser()
      if (!active) return
      if (!user) {
        setView({ kind: 'signed_out' })
        return
      }
      setCurrentEmail(user.email ?? null)

      // Merged in this tab already, and back from the second step: offer the address again.
      const doneEmail = readStorage(ACCOUNT_MERGE_DONE_EMAIL_STORAGE_KEY)
      if (doneEmail) {
        setView({ kind: 'merged', fromEmail: doneEmail })
        return
      }

      const token = readStorage(ACCOUNT_MERGE_TOKEN_STORAGE_KEY)
      if (!token) {
        setView({ kind: 'no_link' })
        return
      }

      try {
        const res = await fetch('/api/account/merge/confirm', {
          headers: { [ACCOUNT_MERGE_TOKEN_HEADER]: token },
          cache: 'no-store',
        })
        const json = await res.json().catch(() => null)
        if (!active) return
        if (!res.ok) {
          if (needsSecondStep(json)) {
            router.push(secondStepUrl(ACCOUNT_MERGE_PAGE))
            return
          }
          setView({ kind: 'refused', message: getErrorMessage(json, { statusCode: res.status, locale }) })
          return
        }
        const data = (json as { data?: { state?: string } } | null)?.data
        if (data?.state === 'merged') {
          writeStorage(ACCOUNT_MERGE_TOKEN_STORAGE_KEY, null)
          setView({ kind: 'already' })
          return
        }
        setView({ kind: 'ready', preview: data as AccountMergePreview })
      } catch (err) {
        if (active) setView({ kind: 'refused', message: getErrorMessage(err, { locale }) })
      }
    })()
    return () => {
      active = false
    }
  }, [locale, router])

  async function handleMerge() {
    const token = readStorage(ACCOUNT_MERGE_TOKEN_STORAGE_KEY)
    if (!token || busy) return
    setBusy(true)
    setFailure(null)
    try {
      const res = await fetch('/api/account/merge/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        if (needsSecondStep(json)) {
          router.push(secondStepUrl(ACCOUNT_MERGE_PAGE))
          return
        }
        setFailure(getErrorMessage(json, { statusCode: res.status, locale }))
        return
      }
      const fromEmail = (json as { data?: { from_email?: string | null } } | null)?.data?.from_email ?? null
      writeStorage(ACCOUNT_MERGE_TOKEN_STORAGE_KEY, null)
      writeStorage(ACCOUNT_MERGE_DONE_EMAIL_STORAGE_KEY, fromEmail)
      setView({ kind: 'merged', fromEmail })
    } catch (err) {
      setFailure(getErrorMessage(err, { locale }))
    } finally {
      setBusy(false)
    }
  }

  async function handleChangeEmail(email: string) {
    if (busy) return
    setBusy(true)
    setFailure(null)
    try {
      const res = await fetch('/api/account/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        if (needsSecondStep(json)) {
          router.push(secondStepUrl(ACCOUNT_MERGE_PAGE))
          return
        }
        setFailure(getErrorMessage(json, { statusCode: res.status, locale }))
        return
      }
      writeStorage(ACCOUNT_MERGE_DONE_EMAIL_STORAGE_KEY, null)
      setView({ kind: 'email_requested', email })
    } catch (err) {
      setFailure(getErrorMessage(err, { locale }))
    } finally {
      setBusy(false)
    }
  }

  function handleKeepEmail() {
    writeStorage(ACCOUNT_MERGE_DONE_EMAIL_STORAGE_KEY, null)
    router.push(SETTINGS_ACCOUNT)
  }

  const toSettings = (
    <StandaloneSmall>
      <Link href={SETTINGS_ACCOUNT} className={STANDALONE_LINK_CLASS}>
        {t('to_settings')}
      </Link>
    </StandaloneSmall>
  )

  if (view.kind === 'loading') {
    return (
      <StandalonePage width="link" busy>
        <Skeleton className="h-7 w-48" />
        <Skeleton className="mt-3 h-4 w-full" />
        <Skeleton className="mt-6 h-24 w-full" />
      </StandalonePage>
    )
  }

  if (view.kind === 'signed_out') {
    return (
      <StandalonePage width="link">
        <StandaloneHeading title={t('signed_out_title')} sub={t('signed_out_sub')} />
        <StandaloneStack>
          <Button asChild>
            <Link href={`/login?next=${encodeURIComponent(ACCOUNT_MERGE_PAGE)}`}>{t('sign_in')}</Link>
          </Button>
        </StandaloneStack>
      </StandalonePage>
    )
  }

  if (view.kind === 'no_link' || view.kind === 'refused' || view.kind === 'already') {
    const sub = view.kind === 'no_link' ? t('no_link') : view.kind === 'already' ? t('already') : view.message
    return (
      <StandalonePage width="link">
        <StandaloneHeading title={t('title')} sub={sub} />
        {toSettings}
      </StandalonePage>
    )
  }

  if (view.kind === 'email_requested') {
    return (
      <StandalonePage width="link">
        <StandaloneHeading
          title={t('email_requested_title')}
          sub={t('email_requested_sub', { current: currentEmail ?? '', email: view.email })}
        />
        {toSettings}
      </StandalonePage>
    )
  }

  if (view.kind === 'merged') {
    const offer = view.fromEmail && view.fromEmail !== currentEmail?.toLowerCase() ? view.fromEmail : null
    return (
      <StandalonePage width="link">
        <StandaloneHeading
          title={t('done_title')}
          sub={view.fromEmail ? t('done_sub', { from: view.fromEmail }) : t('done_sub_plain')}
        />
        {offer ? (
          <>
            <StandaloneStack>
              <Button loading={busy} onClick={() => void handleChangeEmail(offer)}>
                {t('change_email', { email: offer })}
              </Button>
              <Button variant="ghost" onClick={handleKeepEmail} disabled={busy}>
                {t('keep_email', { email: currentEmail ?? '' })}
              </Button>
              <RowFailure>{failure}</RowFailure>
            </StandaloneStack>
            <StandaloneSmall>{t('change_email_help')}</StandaloneSmall>
          </>
        ) : (
          toSettings
        )}
      </StandalonePage>
    )
  }

  const { preview } = view
  const companyRole = (role: string) =>
    ['owner', 'admin', 'member', 'viewer', 'invoicer'].includes(role) ? tRoles(`members_role_${role}`) : role
  const teamRole = (role: string) =>
    ['owner', 'admin', 'member'].includes(role) ? tTeamRoles(`role_${role}`) : role
  const nothingNew = preview.companies.length === 0 && preview.teams.length === 0

  return (
    <StandalonePage width="link">
      <StandaloneHeading
        title={t('title')}
        sub={t('sub', { from: preview.from_email, into: currentEmail ?? '' })}
      />
      <StandaloneStack>
        {nothingNew ? (
          <p className="text-sm text-foreground/80">{t('nothing_new')}</p>
        ) : (
          <StandaloneFacts
            rows={[
              ...preview.companies.map((company) => ({
                key: `c-${company.id}`,
                label: company.name,
                value: companyRole(company.role),
              })),
              ...preview.teams.map((team) => ({
                key: `t-${team.id}`,
                label: t('team_label', { name: team.name }),
                value: teamRole(team.role),
              })),
            ]}
          />
        )}
        {preview.agent_keys > 0 && (
          <p className="text-sm text-foreground/80">{t('agent_keys', { count: preview.agent_keys })}</p>
        )}
        <Button loading={busy} onClick={() => void handleMerge()}>
          {busy ? t('merging') : t('confirm')}
        </Button>
        <RowFailure>{failure}</RowFailure>
      </StandaloneStack>
      <StandaloneSmall>
        {t('after', { from: preview.from_email })}{' '}
        <Link href={SETTINGS_ACCOUNT} className={STANDALONE_LINK_CLASS}>
          {t('cancel')}
        </Link>
      </StandaloneSmall>
    </StandalonePage>
  )
}
