import { notFound, redirect } from 'next/navigation'
import { getReport } from '@/lib/reports/catalog'
import { FocusedReport } from '@/components/reports/FocusedReport'
import { ownerTaxHref as ownerTaxHrefFor } from '@/lib/bolaget/gate'
import { incomeTaxApiAvailable } from '@/lib/skatteverket/income-tax-api'
import { getDashboardAuthContext, getDashboardCompanyId, getDashboardFiscalPeriods } from '../../request-context'
import type { FiscalPeriod } from '@/types'

/**
 * Focused single-report route. Unknown slugs 404; reports that own a dedicated
 * route (cash flow, annual report, KPI, SIE) redirect there. Everything else
 * renders inside the shared focused-report shell.
 */
export default async function ReportSlugPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const [{ slug }, query] = await Promise.all([params, searchParams])
  const report = getReport(slug)
  if (!report) notFound()
  if (report.route) {
    // The old bankavstämning deep link (?autorun=1 from the transactions
    // inbox) keeps working on the page that absorbed it.
    redirect(slug === 'bank-reconciliation' && query.autorun === '1' ? `${report.route}?autorun=1` : report.route)
  }

  const companyId = await getDashboardCompanyId()
  const needsFiscalPeriod = report.params !== 'calendar' && report.params !== 'none'
  // Request-cached: the dashboard layout already read the same list.
  const { data: periods } = companyId && needsFiscalPeriod
    ? await getDashboardFiscalPeriods()
    : { data: [] }

  // The owner's K10 belongs with the company's INK2: the declaration links
  // to the K10 underlag where the company has Ägarskatt.
  const ownerTaxHref = slug === 'ink2-declaration' && companyId
    ? await ownerTaxHrefFor((await getDashboardAuthContext()).supabase, companyId)
    : null

  // Whether the INK2 and INK3 pages offer to send the return to Skatteverket:
  // their help and notes say how the return is filed from there.
  const sendsReturn =
    (slug === 'ink2-declaration' || slug === 'ink3-declaration') && companyId !== null && incomeTaxApiAvailable(companyId)

  return (
    <FocusedReport
      slug={slug}
      initialPeriods={(periods ?? []) as FiscalPeriod[]}
      initialCompanyId={companyId}
      ownerTaxHref={ownerTaxHref}
      sendsReturn={sendsReturn}
    />
  )
}
