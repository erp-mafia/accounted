'use client'

import { useTranslations } from 'next-intl'
import { PeppolReceiveSettings } from '@/components/settings/PeppolReceiveSettings'
import { KallorBackLink, SettingsSectionHeader } from '@/components/settings/SettingsRows'

/** Kopplingar → E-faktura via Peppol (moved out of Fakturering on 2026-09-24). */
export function PeppolSettingsContent() {
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')

  return (
    <div>
      <KallorBackLink />
      <SettingsSectionHeader title={tNav('peppol')} intro={tIntro('peppol')} />
      <PeppolReceiveSettings />
    </div>
  )
}
