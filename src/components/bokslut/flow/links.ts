import type { AnnualReportFlowStepKey } from '@/lib/bokslut/arsredovisning/flow/steps'

/** The årsredovisning's address: the nine steps or, with ?vy=klassisk, the one page. */
export const ANNUAL_REPORT_PAGE_PATH = '/bookkeeping/year-end/arsredovisning'

/** The query that opens the one-page årsredovisning for a company with the nine steps. */
const ONE_PAGE_QUERY = 'vy=klassisk'

/**
 * The path the one-page årsredovisning keeps its year under
 * (useUrlFiscalPeriod): with ?vy=klassisk when it was opened with it, so a
 * year picked there stays on the one page.
 */
export function onePageYearPath(searchParams: { get(name: string): string | null }): string {
  return searchParams.get('vy') === 'klassisk' ? `${ANNUAL_REPORT_PAGE_PATH}?${ONE_PAGE_QUERY}` : ANNUAL_REPORT_PAGE_PATH
}

/** The section of the one-page årsredovisning that answers what a step asks. */
const ONE_PAGE_SECTION: Readonly<Record<AnnualReportFlowStepKey, string>> = {
  company: 'ar-step-scope',
  income_statement: 'ar-step-content',
  balance_sheet: 'ar-step-content',
  tax: 'ar-step-content',
  disposition: 'ar-step-content',
  notes: 'ar-step-content',
  directors_report: 'ar-step-content',
  signatures: 'ar-step-board',
  filing: 'ar-step-agm',
}

/**
 * The one-page årsredovisning for the year, which every company can still
 * open, at the section that answers the step's questions when one is given.
 */
export function onePageHref(periodId: string, step?: AnnualReportFlowStepKey): string {
  const href = `${ANNUAL_REPORT_PAGE_PATH}?period=${encodeURIComponent(periodId)}&${ONE_PAGE_QUERY}`
  return step ? `${href}#${ONE_PAGE_SECTION[step]}` : href
}

/**
 * The SIE export, opened on the export view with its dialog (the report
 * catalog's sie-export route, src/lib/reports/catalog.ts): the file a
 * redovisningskonsult or revisor prepares the årsredovisning from where
 * Accounted cannot.
 */
export const SIE_EXPORT_HREF = '/import?view=export#sie-export'

/** The SIE import, opened on its wizard: a year's verifikat brought into Accounted. */
export const SIE_IMPORT_HREF = '/import?mode=sie'
