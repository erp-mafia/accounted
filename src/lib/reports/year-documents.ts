import type { EntityType, FiscalPeriod } from '@/types'
import { getReport, reportAppliesToForm, type ReportDescriptor } from './catalog'

/**
 * The documents a räkenskapsår ends in, in the order a closed year lists
 * them: the year's own document (årsredovisning or förenklat årsbokslut),
 * then its income declaration. Which of them a company gets is each catalog
 * entry's legal-form gate, the one Rapporter shows them by, so the Bokslut
 * page and the report library cannot disagree about a form.
 */
const YEAR_DOCUMENT_SLUGS = [
  'arsredovisning',
  'forenklat-arsbokslut',
  'ink2-declaration',
  'ne-declaration',
  'ink3-declaration',
] as const

/** The catalog's year documents the company's legal form gets; none while the form is unknown. */
export function yearDocumentReports(entityType: EntityType | undefined): ReportDescriptor[] {
  if (entityType === undefined) return []
  return YEAR_DOCUMENT_SLUGS.map((slug) => getReport(slug)).filter(
    (report): report is ReportDescriptor =>
      report !== undefined && (!report.entityType || reportAppliesToForm(report.entityType, entityType)),
  )
}

/**
 * Where a year document opens on the given year. A document with a page of
 * its own takes the year as ?period=; a focused report opens on the year its
 * URL window lies in, here the year's last day, as the year-end result and
 * the årsredovisning's tax step link the INK2.
 */
export function yearDocumentHref(
  report: ReportDescriptor,
  period: Pick<FiscalPeriod, 'id' | 'period_end'>,
): string {
  if (report.route) return `${report.route}?period=${encodeURIComponent(period.id)}`
  return `/reports/${report.slug}?from_date=${period.period_end}&to_date=${period.period_end}`
}
