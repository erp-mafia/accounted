'use client'

import { useTranslations } from 'next-intl'
import { WhatsAppLinkPanel } from '@/components/extensions/general/WhatsAppLinkPanel'
import { WhatsAppCompanyLinkPanel } from '@/components/extensions/general/WhatsAppCompanyLinkPanel'
import { WhatsAppMark } from '@/components/extensions/general/WhatsAppMark'
import { SettingsBackLink, SettingsSectionHeader } from '@/components/settings/SettingsRows'

export function WhatsAppSettingsContent() {
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')

  return (
    <div>
      <SettingsBackLink href="/settings/connections" label={tNav('connections')} />
      <SettingsSectionHeader
        title={tNav('whatsapp')}
        intro={tIntro('whatsapp')}
        mark={<WhatsAppMark size={26} />}
      />
      <WhatsAppLinkPanel />
      <WhatsAppCompanyLinkPanel />
    </div>
  )
}
