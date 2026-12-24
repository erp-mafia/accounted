'use client'

import { useTranslations } from 'next-intl'
import { useCallback, useState } from 'react'
import { Switch } from '@/components/ui/switch'
import { RowFailure } from '@/components/ui/row-failure'
import { useSaveSettings } from '@/components/settings/use-save-settings'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowEnd,
} from '@/components/settings/SettingsRows'
import type { CompanySettings } from '@/types'

interface InvoicePaymentLinkSettingsProps {
  settings: CompanySettings
  onUpdate: (updates: Partial<CompanySettings>) => void
}

/**
 * Opt-in for the invoice payment-link feature. Off (the default) hides the
 * payment-link field in the invoice editor and stops automatic Stripe link
 * creation on send; the send routes enforce the same setting server-side.
 */
export function InvoicePaymentLinkSettings({ settings, onUpdate }: InvoicePaymentLinkSettingsProps) {
  const t = useTranslations('settings_payment_links')
  const saveSettings = useSaveSettings()
  const [isSaving, setIsSaving] = useState(false)
  // A failed save says so under the switch's row (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)

  const saveToggle = useCallback(async (value: boolean) => {
    setFailure(null)
    setIsSaving(true)
    const saved = await saveSettings(
      { invoice_payment_links_enabled: value },
      { failedTitle: t('toast_save_failed'), onFailure: setFailure },
    )
    if (saved) onUpdate({ invoice_payment_links_enabled: value })
    setIsSaving(false)
  }, [onUpdate, saveSettings, t])

  return (
    <SettingsGroup label={t('heading')}>
      <SettingsRow label={t('enable_label')} help={t('enable_help')}>
        <SettingsRowEnd>
          <Switch
            checked={settings.invoice_payment_links_enabled ?? false}
            onCheckedChange={saveToggle}
            disabled={isSaving}
            aria-label={t('enable_label')}
          />
        </SettingsRowEnd>
        <RowFailure className="basis-full">{failure}</RowFailure>
      </SettingsRow>
    </SettingsGroup>
  )
}
