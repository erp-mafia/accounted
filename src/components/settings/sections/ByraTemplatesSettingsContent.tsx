'use client'

import { useTranslations } from 'next-intl'
import { ByraTemplatesPanel } from '@/components/settings/BookingTemplatesPanel'
import { SettingsSectionHeader } from '@/components/settings/SettingsRows'
import { EmptyState } from '@/components/ui/empty-state'
import { useCompany } from '@/contexts/CompanyContext'

/**
 * The byrå's settings, Mallar för klienterna: the templates every client of
 * the byrå books with (team templates), edited here, read-only in each
 * client's Bokföringsmallar. The template routes read the team from the open
 * company, so the list is edited while one of the byrå's clients is open
 * (the cockpit keeps the last client opened); otherwise the page says to
 * open one.
 */
export function ByraTemplatesSettingsContent() {
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const t = useTranslations('settings_booking_templates')
  const { company, byraTeam } = useCompany()

  return (
    <div>
      <SettingsSectionHeader title={tNav('byra_templates')} intro={tIntro('byra_templates')} />
      {!byraTeam ? (
        <EmptyState title={t('byra_only')} />
      ) : company?.team_id !== byraTeam.id ? (
        <EmptyState
          title={t('byra_open_client')}
          actionLabel={t('byra_open_client_action')}
          actionHref={byraTeam.cockpitHref ?? '/clients'}
        />
      ) : (
        <ByraTemplatesPanel teamId={byraTeam.id} />
      )}
    </div>
  )
}
