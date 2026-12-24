'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Switch } from '@/components/ui/switch'
import { RowFailure } from '@/components/ui/row-failure'
import { SettingsRow } from '@/components/settings/SettingsRows'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { stopAnalytics } from '@/lib/analytics/client'

/**
 * Inställningar → Konto: the person's own analytics choice, the same one the
 * acceptance prompt asked. A change reloads the page: saying yes starts
 * PostHog through AnalyticsIdentify, saying no stops it here and the reload
 * keeps it from starting again.
 */
export function AnalyticsConsentRow() {
  const t = useTranslations('settings')
  const locale = useLocale() as ErrorLocale
  const [granted, setGranted] = useState<boolean | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  // A save that failed says so under the row (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)

  // Self-contained client read, like the other rows on this page.
  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const res = await fetch('/api/user/analytics-consent')
        const body = await res.json().catch(() => null)
        if (active && res.ok) setGranted((body?.data?.granted as boolean | null) ?? null)
      } finally {
        if (active) setLoaded(true)
      }
    })()
    return () => {
      active = false
    }
  }, [])

  async function change(next: boolean) {
    setFailure(null)
    setSaving(true)
    try {
      const res = await fetch('/api/user/analytics-consent', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ granted: next }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setFailure(`${t('analytics_consent_failed')}: ${getErrorMessage(body, { statusCode: res.status, locale })}`)
        return
      }
      setGranted(next)
      if (!next) stopAnalytics()
      window.location.reload()
    } catch (error) {
      setFailure(`${t('analytics_consent_failed')}: ${getErrorMessage(error, { locale })}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsRow label={t('analytics_consent_label')} help={t('analytics_consent_help')}>
      <Switch
        checked={granted !== false}
        disabled={!loaded || saving}
        aria-label={t('analytics_consent_label')}
        onCheckedChange={(next) => void change(next)}
      />
      <RowFailure className="basis-full">{failure}</RowFailure>
    </SettingsRow>
  )
}
