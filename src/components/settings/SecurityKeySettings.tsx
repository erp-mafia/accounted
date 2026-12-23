'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  enrollWebauthn,
  fetchMfaStatus,
  unenrollFactor,
  verifyWebauthn,
  verifiedWebauthnFactors,
  type MfaFactor,
} from '@/lib/auth/session-client'
import { browserSupportsWebauthn, createWebauthnCredential } from '@/lib/auth/webauthn-browser'
import { isWebauthnMfaEnabled } from '@/lib/auth/webauthn-mfa'
import { isMfaRequired } from '@/lib/auth/mfa'
import { needsSecondStep, secondStepUrl } from '@/lib/auth/second-step'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { SettingsRow, SettingsRowEnd, SettingsRowNote } from '@/components/settings/SettingsRows'

const webauthnEnabled = isWebauthnMfaEnabled()
const mfaRequired = isMfaRequired()

/** RowFailure key of the add button (a key's own row is keyed by its factor id). */
const ADD_ROW = 'add'

/**
 * Security keys (WebAuthn) as a second factor next to TOTP (crm#1448).
 * Renders nothing unless NEXT_PUBLIC_WEBAUTHN_MFA_ENABLED is on, so the
 * security settings stay exactly as they were until the flag flips.
 *
 * Adding a key while another factor is verified needs an AAL2 session
 * (GoTrue's rule), and so does removing one: both refusals send the user
 * through /mfa/verify, like the TOTP row. Where MFA is mandatory the last
 * remaining factor cannot be removed here.
 */
export function SecurityKeySettings() {
  if (!webauthnEnabled) return null
  return <SecurityKeyRow />
}

function SecurityKeyRow() {
  const t = useTranslations('settings_security')
  const { toast } = useToast()
  const router = useRouter()
  const [keys, setKeys] = useState<MfaFactor[] | null>(null)
  const [verifiedCount, setVerifiedCount] = useState(0)
  const [adding, setAdding] = useState(false)
  const [removingId, setRemovingId] = useState<string | null>(null)
  // A remove that failed says so under that key (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [supported, setSupported] = useState(true)

  const load = useCallback(async () => {
    const status = await fetchMfaStatus()
    setKeys(verifiedWebauthnFactors(status))
    setVerifiedCount(status?.factors.filter((factor) => factor.status === 'verified').length ?? 0)
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSupported(browserSupportsWebauthn())
    void load()
  }, [load])

  const handleAdd = async () => {
    clearRowFailure()
    setAdding(true)
    try {
      const started = await enrollWebauthn()
      if (started.error || !started.data) {
        if (needsSecondStep(started.error)) {
          router.push(secondStepUrl())
          return
        }
        failRow(ADD_ROW, `${t('toast_security_key_failed_title')}: ${getUserErrorMessage(started.error)}`)
        return
      }
      const credential = await createWebauthnCredential(started.data.publicKey)
      if (!credential) {
        failRow(ADD_ROW, `${t('toast_security_key_failed_title')}: ${t('toast_security_key_cancelled')}`)
        return
      }
      const { error } = await verifyWebauthn({
        factorId: started.data.factorId,
        challengeId: started.data.challengeId,
        type: 'create',
        credential,
      })
      if (error) {
        failRow(ADD_ROW, `${t('toast_security_key_failed_title')}: ${getUserErrorMessage(error)}`)
        return
      }
      toast({ title: t('toast_security_key_added_title'), description: t('toast_security_key_added_description') })
      await load()
    } catch {
      failRow(ADD_ROW, `${t('toast_security_key_failed_title')}: ${t('toast_try_again')}`)
    } finally {
      setAdding(false)
    }
  }

  const handleRemove = async (factorId: string) => {
    clearRowFailure()
    setRemovingId(factorId)
    try {
      const { error } = await unenrollFactor(factorId)
      if (error) {
        if (needsSecondStep(error)) {
          router.push(secondStepUrl())
          return
        }
        failRow(factorId, `${t('toast_security_key_remove_failed_title')}: ${getUserErrorMessage(error)}`)
        return
      }
      toast({ title: t('toast_security_key_removed_title') })
      await load()
    } catch {
      failRow(factorId, `${t('toast_security_key_remove_failed_title')}: ${t('toast_try_again')}`)
    } finally {
      setRemovingId(null)
    }
  }

  // Mandatory MFA: the last verified factor stays (same rule as the TOTP row).
  const canRemove = !mfaRequired || verifiedCount > 1

  return (
    <SettingsRow label={t('security_keys_title')} help={t('security_keys_description')}>
      {keys === null ? null : keys.length === 0 ? (
        <SettingsRowNote>{t('security_keys_none')}</SettingsRowNote>
      ) : (
        <ul className="basis-full space-y-1">
          {keys.map((key) => (
            <li key={key.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="truncate">{key.friendly_name ?? t('security_keys_title')}</span>
              {canRemove && (
                <Button
                  variant="ghost"
                  onClick={() => handleRemove(key.id)}
                  loading={removingId === key.id}
                  disabled={removingId !== null}
                  aria-label={t('remove_security_key_aria', { name: key.friendly_name ?? t('security_keys_title') })}
                >
                  {t('remove_security_key')}
                </Button>
              )}
              <RowFailure className="basis-full">{failureFor(key.id)}</RowFailure>
            </li>
          ))}
        </ul>
      )}
      <SettingsRowEnd>
        {supported ? (
          <Button variant="outline" onClick={handleAdd} loading={adding} disabled={keys === null}>
            {adding ? t('adding_security_key') : t('add_security_key')}
          </Button>
        ) : (
          <SettingsRowNote>{t('security_key_unsupported')}</SettingsRowNote>
        )}
      </SettingsRowEnd>
      <RowFailure className="basis-full text-right">{failureFor(ADD_ROW)}</RowFailure>
    </SettingsRow>
  )
}
