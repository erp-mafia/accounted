'use client'

import { useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { SegmentedControl } from '@/components/ui/segmented-control'

export type KpiView = 'clients' | 'firm'

/** Nyckeltal shows the clients' books or the firm's own work. Each has its own periods, so the switch starts afresh. */
export function KpiViewSwitch({ view }: { view: KpiView }) {
  const t = useTranslations('byra_key_figures')
  const router = useRouter()
  const [, startNavigation] = useTransition()
  return (
    <SegmentedControl<KpiView>
      value={view}
      onChange={(next) => startNavigation(() => router.push(next === 'firm' ? '/byra/kpi?view=firm' : '/byra/kpi'))}
      options={[
        { value: 'clients', label: t('view_clients') },
        { value: 'firm', label: t('view_firm') },
      ]}
      aria-label={t('view_label')}
    />
  )
}
