import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { PageHeader } from '@/components/ui/page-header'
import { EmptyByraClients } from '@/components/ui/empty-state'
import { fetchByraKpiOverview } from '@/lib/byra/kpi-overview'
import { managesByra } from '@/lib/byra/access-model'
import { loadByraKeyFigures } from '@/lib/byra/time/invoicing/key-figures'
import { createServiceClient } from '@/lib/supabase/server'
import ByraKpiView from '@/components/byra/ByraKpiView'
import { KpiViewSwitch } from '@/components/byra/KpiViewSwitch'
import { FirmKeyFigures } from '@/components/byra/time/invoicing/FirmKeyFigures'
import { HelpPopover } from '@/components/ui/help-popover'
import { getDashboardAuthContext } from '../../request-context'

export const dynamic = 'force-dynamic'

/**
 * Byrå cockpit: Nyckeltal (WL-16). Aggregated cross-client KPI view: period
 * preset + company chips in the URL (shareable, server-refetched), summary
 * tiles, merged monthly chart, and a sortable per-client table. Byrå team
 * members only, like the rest of the cockpit. For the team's owners and admins
 * also the firm's own work (`?view=firm`): what each client gives per hour.
 */
export default async function ByraKpiPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { supabase, user } = await getDashboardAuthContext()
  if (!user) {
    redirect('/login')
  }

  const params = await searchParams
  const period = typeof params.period === 'string' ? params.period : undefined
  if (params.view === 'firm') {
    const figures = await loadByraKeyFigures(supabase, createServiceClient(), user.id, { period })
    if (!figures) redirect('/byra/kpi')
    const [t, tFirm] = await Promise.all([getTranslations('byra'), getTranslations('byra_key_figures')])
    return (
      <div className="space-y-8">
        <PageHeader title={t('kpi_title')} help={<HelpPopover>{tFirm('help')}</HelpPopover>} />
        <FirmKeyFigures data={figures} />
      </div>
    )
  }

  const companiesParam = typeof params.companies === 'string' ? params.companies : undefined
  const companyIds = companiesParam
    ? companiesParam.split(',').filter((id) => id.length > 0)
    : undefined

  const overview = await fetchByraKpiOverview(supabase, user.id, {
    preset: period,
    companyIds,
  })
  if (!overview) {
    redirect('/')
  }

  const t = await getTranslations('byra')
  const viewSwitch = managesByra(overview.role) ? <KpiViewSwitch view="clients" /> : null

  return (
    <div className="space-y-8">
      <PageHeader title={t('kpi_title')} />
      {overview.allClients.length === 0 ? (
        <>
          {viewSwitch}
          <EmptyByraClients canCreate={overview.role === 'owner' || overview.role === 'admin'} />
        </>
      ) : (
        <ByraKpiView
          preset={overview.preset}
          allClients={overview.allClients}
          selectedIds={overview.selectedIds}
          rows={overview.rows}
          months={overview.months}
          viewSwitch={viewSwitch}
        />
      )}
    </div>
  )
}
