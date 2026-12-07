'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  StandaloneHeading,
  StandalonePage,
  StandaloneSmall,
  StandaloneStack,
  STANDALONE_LINK_CLASS,
} from '@/components/standalone/StandalonePage'
import { fetchSessionUser, reloadTo, signOutAndNavigate } from '@/lib/auth/session-client'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { EMPLOYEE_HOME_PATH } from '@/lib/company/no-company-routes'

/**
 * Accept the employer's invite to report absence, as the signed-in account.
 * The account must use the email the invite went to; another account is
 * told so and offered a way to sign in with the right one.
 */
export function EmployeeInviteClient({ token }: { token: string }) {
  const t = useTranslations('employee_absence')
  const locale = useLocale() as ErrorLocale
  const [email, setEmail] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; wrongAccount: boolean } | null>(null)

  useEffect(() => {
    void fetchSessionUser().then((user) => setEmail(user?.email ?? null))
  }, [])

  const accept = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/account/employments/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      if (res.ok) {
        reloadTo(EMPLOYEE_HOME_PATH)
        return
      }
      const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
      setError({
        message: getErrorMessage(body, { statusCode: res.status, locale }),
        wrongAccount: body?.error?.code === 'EMPLOYEE_LOGIN_WRONG_EMAIL',
      })
    } finally {
      setBusy(false)
    }
  }

  const signInAgain = () => {
    void signOutAndNavigate(`/login?next=${encodeURIComponent(`${EMPLOYEE_HOME_PATH}/inbjudan/${token}`)}`)
  }

  return (
    <StandalonePage width="link">
      <StandaloneHeading
        title={t('invite_title')}
        sub={email ? t('invite_signed_in_as', { email }) : undefined}
      />
      <p className="mt-3 text-sm text-foreground">{t('invite_body')}</p>
      <StandaloneStack>
        {error && (
          <p role="alert" className="text-sm text-foreground">
            {error.message}
          </p>
        )}
        <Button type="button" size="lg" loading={busy} onClick={() => void accept()}>
          {t('invite_accept')}
        </Button>
      </StandaloneStack>
      <StandaloneSmall>
        {error?.wrongAccount ? t('invite_wrong_account_hint') : t('invite_only_own')}{' '}
        <button type="button" className={STANDALONE_LINK_CLASS} onClick={signInAgain}>
          {t('invite_other_account')}
        </button>
      </StandaloneSmall>
    </StandalonePage>
  )
}
