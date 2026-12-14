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
import { isBankIdEnabled } from '@/lib/auth/bankid-flags'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { EMPLOYEE_HOME_PATH } from '@/lib/company/no-company-routes'

/**
 * Accept the employer's invite to report absence, as the signed-in account.
 * The account must be the invited employee's: it has the email the invite
 * went to, or a BankID identity with the employee's personnummer. Another
 * account is told which of the two it is missing and offered a way to sign
 * in with the right one.
 */
export function EmployeeInviteClient({ token }: { token: string }) {
  const t = useTranslations('employee_absence')
  const locale = useLocale() as ErrorLocale
  const [email, setEmail] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; wrong: 'email' | 'person' | null } | null>(null)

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
      const code = body?.error?.code
      setError({
        message: getErrorMessage(body, { statusCode: res.status, locale }),
        wrong: code === 'EMPLOYEE_LOGIN_WRONG_EMAIL' ? 'email' : code === 'EMPLOYEE_LOGIN_WRONG_PERSON' ? 'person' : null,
      })
    } finally {
      setBusy(false)
    }
  }

  const signInAgain = () => {
    void signOutAndNavigate(`/login?next=${encodeURIComponent(`${EMPLOYEE_HOME_PATH}/inbjudan/${token}`)}`)
  }

  // What stands before the link to sign in again. The refusal itself is the
  // message above, so this line says only what it adds: the way forward for a
  // person refused as another person, and BankID as a second way in for
  // another email where BankID sign-in is offered.
  const accountHint =
    error?.wrong === 'person'
      ? t('invite_wrong_person_hint')
      : error?.wrong === 'email' && isBankIdEnabled()
        ? t('invite_wrong_account_hint_bankid')
        : t('invite_only_own')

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
        {accountHint}{' '}
        <button type="button" className={STANDALONE_LINK_CLASS} onClick={signInAgain}>
          {t('invite_other_account')}
        </button>
      </StandaloneSmall>
    </StandalonePage>
  )
}
