'use client'

import { useState, useEffect, Suspense } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { fetchSessionUser, signOutEverywhereAndLeave } from '@/lib/auth/session-client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { AuthFormError } from '@/components/auth/AuthFormError'
import { StandaloneHeading, StandalonePage, StandaloneStack } from '@/components/standalone/StandalonePage'
import { userHasPassword } from '@/lib/auth/has-password'
import { safeReturnTo } from '@/lib/auth/safe-return-to'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { passwordSavedDespiteFailure } from '@/lib/auth/password-change-result'

export default function SetPasswordPage() {
  return (
    <Suspense>
      <SetPasswordContent />
    </Suspense>
  )
}

function SetPasswordContent() {
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  // A failed save says so in the form, not in a toast.
  const [formError, setFormError] = useState<string | null>(null)
  // The password IS saved, but the auth server did not confirm that the other
  // devices were signed out (POST /api/account/password answers that as an
  // error). The form is gone then: the same password sent again is refused
  // as unchanged. In its place is the way out the message names.
  const [savedUnconfirmed, setSavedUnconfirmed] = useState(false)
  const tCommon = useTranslations('common')
  const tAuth = useTranslations('auth')
  const t = useTranslations('reset_password')
  const { toast } = useToast()
  const router = useRouter()
  const searchParams = useSearchParams()

  const returnTo = safeReturnTo(searchParams.get('returnTo'), '/settings/account')

  // Users who already have a password don't belong here: bounce them away.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const user = await fetchSessionUser()
      if (cancelled) return
      if (!user) {
        router.replace('/login')
        return
      }
      if (userHasPassword(user)) {
        router.replace(returnTo)
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleSetPassword = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setIsLoading(true)
    setFormError(null)

    const strong =
      password.length >= 8 &&
      /[a-z]/.test(password) &&
      /[A-Z]/.test(password) &&
      /[0-9]/.test(password) &&
      /[^a-zA-Z0-9]/.test(password)

    if (!strong) {
      setFormError(t('weak_description'))
      setIsLoading(false)
      return
    }

    if (password !== confirmPassword) {
      setFormError(`${t('mismatch_title')}. ${t('mismatch_description')}`)
      setIsLoading(false)
      return
    }

    try {
      const res = await fetch('/api/account/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        setFormError(getErrorMessage(body, { fallback: t('set_password_save_failed') }))
        if (passwordSavedDespiteFailure(body)) setSavedUnconfirmed(true)
        return
      }

      toast({
        title: t('saved_title'),
        description: t('set_password_saved_description'),
      })

      router.push(returnTo)
      router.refresh()
    } catch {
      setFormError(t('set_password_unexpected'))
    } finally {
      setIsLoading(false)
    }
  }

  const handleSignOutEverywhere = async () => {
    setIsLoading(true)
    await signOutEverywhereAndLeave()
  }

  return (
    <StandalonePage>
        <StandaloneHeading
          title={t('set_password_title')}
          sub={t('set_password_subtitle')}
        />
        <StandaloneStack>
          {formError && <AuthFormError message={formError} />}
          {savedUnconfirmed ? (
            <Button
              type="button"
              size="lg" className="w-full"
              onClick={handleSignOutEverywhere}
              loading={isLoading}
            >
              {tCommon('logout_everywhere')}
            </Button>
          ) : (
            <form onSubmit={handleSetPassword} className="flex flex-col gap-3">
              <div className="space-y-2">
                <Label htmlFor="password">{tAuth('password_label')}</Label>
                <Input
                  id="password"
                  type="password"
                  autoComplete="new-password"
                  placeholder={t('new_password_placeholder')}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={8}
                  disabled={isLoading}
                  className="h-11"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="confirm_password">{t('confirm_password_label')}</Label>
                <Input
                  id="confirm_password"
                  type="password"
                  autoComplete="new-password"
                  placeholder={t('confirm_password_placeholder')}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  minLength={8}
                  disabled={isLoading}
                  className="h-11"
                />
              </div>
              <Button type="submit" size="lg" className="w-full" loading={isLoading}>
                {isLoading ? t('submitting') : t('submit')}
              </Button>
            </form>
          )}
        </StandaloneStack>
    </StandalonePage>
  )
}
