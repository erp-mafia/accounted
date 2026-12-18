import { getDashboardCompanyId, getDashboardCompanyMemberships } from '../../../request-context'
import { AnnualReportFlow } from '@/components/bokslut/flow/AnnualReportFlow'
import { flowCoversForm } from '@/lib/bokslut/arsredovisning/flow/steps'
import { isAnnualReportFlowEnabled } from '@/lib/env/annual-report-flow-switch'
import { incomeTaxApiAvailable } from '@/lib/skatteverket/income-tax-api'
import ClassicArsredovisningPage from './classic-page'

/**
 * /bookkeeping/year-end/arsredovisning: the nine-step årsredovisning for a
 * company with the annual_report_flow switch whose form the steps are
 * written for, the one-page årsredovisning for every other company.
 * ?vy=klassisk opens the one page for a switched-on company too; both read
 * and write the same document.
 */
export default async function ArsredovisningPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const [companyId, params] = await Promise.all([getDashboardCompanyId(), searchParams])
  if (params.vy !== 'klassisk' && isAnnualReportFlowEnabled(companyId)) {
    // Read only for a switched-on company: request-cached with the layout on a full load.
    const memberships = await getDashboardCompanyMemberships()
    const company = memberships.data?.find((membership) => membership.company_id === companyId)?.companies as
      | { entity_type?: unknown }
      | null
      | undefined
    if (flowCoversForm(company?.entity_type)) {
      return <AnnualReportFlow sendsReturn={companyId !== null && incomeTaxApiAvailable(companyId)} />
    }
  }
  return <ClassicArsredovisningPage />
}
