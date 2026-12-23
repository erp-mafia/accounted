'use client'

import { useTranslations, useLocale } from 'next-intl'
import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import {
  fetchMfaStatus,
  fetchSessionUser,
  unenrollFactor,
  verifiedTotpFactor,
} from '@/lib/auth/session-client'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { ShieldCheckIcon, ShieldExclamationIcon, SpinnerIcon } from '@/components/icons'
import { isMfaRequired } from '@/lib/auth/mfa'
import { isBankIdEnabled } from '@/lib/auth/bankid-flags'
import { isSelfHosted as readSelfHostedFlag } from '@/lib/env/public-flags'
import { AutoLogoutToggle } from '@/components/settings/AutoLogoutToggle'
import { BankIdSettings } from '@/components/settings/BankIdSettings'
import { SecurityKeySettings } from '@/components/settings/SecurityKeySettings'
import { userHasPassword } from '@/lib/auth/has-password'
import { passwordSavedDespiteFailure } from '@/lib/auth/password-change-result'
import { needsSecondStep, secondStepUrl } from '@/lib/auth/second-step'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import {
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
} from '@/components/settings/SettingsRows'

const isSelfHosted = readSelfHostedFlag()
const mfaRequired = isMfaRequired()
const bankIdEnabled = isBankIdEnabled()

/** Two-step verification is turned on on a page of its own, which comes back to this one. */
const ENROLL_HREF = `/mfa/enroll?returnTo=${encodeURIComponent('/settings/security')}`

/** RowFailure keys of the two rows with an action. */
const PASSWORD_ROW = 'password'
const MFA_ROW = 'mfa'

export function SecuritySettings() {
  const t = useTranslations('settings_security')
  const errorLocale = useLocale() as ErrorLocale
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [isChangingPassword, setIsChangingPassword] = useState(false)
  const [hasMfa, setHasMfa] = useState(false)
  const [isLoadingMfa, setIsLoadingMfa] = useState(true)
  const [isUnenrolling, setIsUnenrolling] = useState(false)
  // A failed password change or two-factor removal says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [mfaFactorId, setMfaFactorId] = useState<string | null>(null)
  const [hasPassword, setHasPassword] = useState<boolean | null>(null)
  const { toast } = useToast()
  const router = useRouter()

  useEffect(() => {
    async function loadStatus() {
      const [mfaStatus, user] = await Promise.all([fetchMfaStatus(), fetchSessionUser()])
      const verifiedFactor = verifiedTotpFactor(mfaStatus)
      setHasMfa(!!verifiedFactor)
      setMfaFactorId(verifiedFactor?.id ?? null)
      setHasPassword(user ? userHasPassword(user) : null)
      setIsLoadingMfa(false)
    }
    loadStatus()
  }, [])

  const handleChangePassword = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    clearRowFailure()
    setIsChangingPassword(true)

    const strong = newPassword.length >= 8
      && /[a-z]/.test(newPassword)
      && /[A-Z]/.test(newPassword)
      && /[0-9]/.test(newPassword)
      && /[^a-zA-Z0-9]/.test(newPassword)

    if (!strong) {
      failRow(PASSWORD_ROW, `${t('toast_weak_password_title')}: ${t('toast_weak_password_description')}`)
      setIsChangingPassword(false)
      return
    }

    if (newPassword !== confirmPassword) {
      failRow(PASSWORD_ROW, `${t('toast_mismatch_title')}: ${t('toast_mismatch_description')}`)
      setIsChangingPassword(false)
      return
    }

    try {
      const res = await fetch('/api/account/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: newPassword }),
      })

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: unknown }
        // The auth server wants the code from the authenticator app first. The
        // form is empty when they come back, so the sentence goes with them.
        if (needsSecondStep(body)) {
          toast({ title: getUserErrorMessage(body, { locale: errorLocale }) })
          router.push(secondStepUrl())
          return
        }
        // The password IS saved; the auth server did not confirm that the
        // other devices were signed out. Say that, never "could not update",
        // and empty the form: the same password sent again is refused as
        // unchanged. "Logga ut från alla enheter", which the message names,
        // is on this page under Session.
        if (passwordSavedDespiteFailure(body)) {
          failRow(PASSWORD_ROW, `${t('toast_password_saved_unconfirmed_title')}: ${getUserErrorMessage(body, { locale: errorLocale })}`)
          setNewPassword('')
          setConfirmPassword('')
          setHasPassword(true)
          return
        }
        failRow(
          PASSWORD_ROW,
          `${t('toast_update_failed_title')}: ${getUserErrorMessage(body, { locale: errorLocale, fallback: t('toast_update_failed_description') })}`,
        )
        return
      }

      toast({
        title: t('toast_password_updated_title'),
        description: t('toast_password_updated_description'),
      })
      setNewPassword('')
      setConfirmPassword('')
      setHasPassword(true)
    } catch {
      failRow(PASSWORD_ROW, `${t('toast_generic_error_title')}: ${t('toast_try_again')}`)
    } finally {
      setIsChangingPassword(false)
    }
  }

  const handleUnenrollMfa = async () => {
    if (!mfaFactorId) return
    clearRowFailure()
    setIsUnenrolling(true)

    try {
      const { error } = await unenrollFactor(mfaFactorId)

      if (error) {
        // mfa.unenroll requires AAL2: for BankID-linked users at AAL1 (the
        // shouldEnforceMfa skip path), this is the only way to step up.
        if (needsSecondStep(error)) {
          router.push(secondStepUrl())
          return
        }
        failRow(MFA_ROW, `${t('toast_unenroll_failed_title')}: ${getUserErrorMessage(error)}`)
        return
      }

      toast({
        title: t('toast_mfa_disabled_title'),
        description: t('toast_mfa_disabled_description'),
      })
      setHasMfa(false)
      setMfaFactorId(null)
    } catch {
      failRow(MFA_ROW, `${t('toast_generic_error_title')}: ${t('toast_try_again')}`)
    } finally {
      setIsUnenrolling(false)
    }
  }

  return (
    <SettingsGroup label={t('group_security')}>
      {bankIdEnabled && <BankIdSettings />}

      {/* BankID-only users with no password: set-password row before the rest */}
      {hasPassword === false && (
        <SettingsRow
          label={t('set_password_title')}
          help={t('set_password_description')}
        >
          <SettingsRowEnd>
            <Button
              onClick={() =>
                router.push('/account/set-password?returnTo=/settings/security')
              }
            >
              {t('set_password_button')}
            </Button>
          </SettingsRowEnd>
        </SettingsRow>
      )}

      {/* Change password: hidden when the user has no password (the row
          above handles the set-initial-password flow). */}
      {hasPassword !== false && (
        <form onSubmit={handleChangePassword}>
          <SettingsRow
            label={t('new_password_label')}
            htmlFor="new_password"
            help={t('change_password_description')}
            align="baseline"
          >
            <SettingsInput
              id="new_password"
              type="password"
              autoComplete="new-password"
              placeholder={t('new_password_placeholder')}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
              minLength={8}
              disabled={isChangingPassword}
            />
          </SettingsRow>
          <SettingsRow
            label={t('confirm_password_label')}
            htmlFor="confirm_new_password"
            align="baseline"
          >
            <SettingsInput
              id="confirm_new_password"
              type="password"
              autoComplete="new-password"
              placeholder={t('confirm_password_placeholder')}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              minLength={8}
              disabled={isChangingPassword}
            />
            <SettingsRowEnd>
              <Button type="submit" loading={isChangingPassword}>
                {isChangingPassword ? t('saving') : t('update_password_button')}
              </Button>
            </SettingsRowEnd>
            <RowFailure className="basis-full">{failureFor(PASSWORD_ROW)}</RowFailure>
          </SettingsRow>
        </form>
      )}

      {/* MFA: hidden for self-hosted */}
      {!isSelfHosted && (
        <SettingsRow
          label={t('mfa_title')}
          help={
            <>
              <p>{t('mfa_description')}</p>
              {!isLoadingMfa && !hasMfa && (
                <p className="mt-2">{t('mfa_inactive_description')}</p>
              )}
            </>
          }
        >
          {isLoadingMfa ? (
            // As tall as the button that replaces it, so the rows below stay put.
            <span className="inline-flex min-h-7 items-center gap-2 text-xs text-muted-foreground pointer-coarse:min-h-10">
              <SpinnerIcon className="h-3.5 w-3.5 animate-spin" />
              {t('loading')}
            </span>
          ) : hasMfa ? (
            <>
              <span className="text-xs text-muted-foreground">{t('mfa_active_title')}</span>
              <SettingsRowNote>{t('mfa_active_description')}</SettingsRowNote>
              <SettingsRowEnd>
                {mfaRequired ? (
                  // Required by the hosted config: no disable action exists,
                  // so the reason stays visible as the row's status.
                  <SettingsRowNote>{t('mfa_required_note')}</SettingsRowNote>
                ) : (
                  <Button
                    variant="outline"
                    onClick={handleUnenrollMfa}
                    loading={isUnenrolling}
                  >
                    {!isUnenrolling && <ShieldExclamationIcon className="h-3.5 w-3.5" />}
                    {isUnenrolling ? t('disabling') : t('disable_mfa')}
                  </Button>
                )}
              </SettingsRowEnd>
              <RowFailure className="basis-full">{failureFor(MFA_ROW)}</RowFailure>
            </>
          ) : (
            <>
              <SettingsRowNote>{t('mfa_inactive_title')}</SettingsRowNote>
              <SettingsRowEnd>
                {hasPassword === false ? (
                  <Button
                    variant="outline"
                    onClick={() =>
                      router.push(`/account/set-password?returnTo=${encodeURIComponent(ENROLL_HREF)}`)
                    }
                  >
                    {t('set_password_first')}
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    onClick={() =>
                      router.push(ENROLL_HREF)
                    }
                  >
                    <ShieldCheckIcon className="h-4 w-4" />
                    {t('enable_mfa')}
                  </Button>
                )}
              </SettingsRowEnd>
            </>
          )}
        </SettingsRow>
      )}

      {/* Security keys (crm#1448): renders nothing unless the WebAuthn MFA
          flag is on, and never on self-hosted (the flag reads it). */}
      <SecurityKeySettings />

      {/* Automatic logout: per-user opt-in, renders nothing on self-hosted */}
      <AutoLogoutToggle />
    </SettingsGroup>
  )
}
