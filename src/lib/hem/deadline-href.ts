/**
 * Where a deadline is dealt with: the page that prepares the declaration,
 * the document or the payment it stands for, on the period it names. One with
 * no page of its own (a date someone wrote in, an årsstämma, Intrastat) leads
 * to the list of deadlines, where every one can be opened and marked as done.
 * Pure: Hem's block reads the rows.
 */
import { filesIncomeReturn, preparesArsredovisning, preparesForenklatArsbokslut } from '@/lib/company/entity-type'
import { fiscalPeriodForVatYear } from '@/lib/reports/period-dates'
import { withReportState } from '@/lib/reports/report-drilldown'
import { vatFilingPeriodFromTaxPeriod } from '@/lib/vat/filing-record'
import { vatPeriodHref } from '@/lib/vat/period-selection'
import type { EntityType, TaxDeadlineType } from '@/types'

export const DEADLINES_PATH = '/deadlines'

/** The report of each income return the product prepares. */
const INCOME_RETURN_REPORT = { INK2: 'ink2-declaration', NE: 'ne-declaration', INK3: 'ink3-declaration' } as const

export interface DeadlineCompany {
  /** Null when the form is not known: a deadline that depends on it then leads to the list. */
  entityType: EntityType | null
  fiscalPeriods: ReadonlyArray<{ id: string; period_start: string; period_end: string }>
  today: string
}

export function deadlineHref(
  deadline: { tax_deadline_type: TaxDeadlineType | null; tax_period: string | null },
  { entityType, fiscalPeriods, today }: DeadlineCompany,
): string {
  // A yearly deadline names its räkenskapsår as a yearly VAT period does: by the year it ends in.
  const fiscalYear = () => {
    const named = vatFilingPeriodFromTaxPeriod(deadline.tax_period)
    return named?.period_type === 'yearly' ? fiscalPeriodForVatYear(fiscalPeriods, named.year, today) : null
  }
  const yearEnd = (page: string) => {
    const year = fiscalYear()
    return year ? `${page}?period=${year.id}` : page
  }

  switch (deadline.tax_deadline_type) {
    case 'moms_monthly':
    case 'moms_quarterly':
    case 'moms_yearly':
      return vatPeriodHref(deadline.tax_period)
    case 'periodisk_sammanstallning':
      return '/reports/periodisk-sammanstallning'
    case 'oss_quarterly':
      return '/reports/oss-underlag'
    case 'arbetsgivardeklaration':
      return '/salary'
    case 'f_skatt':
    case 'skatteinbetalning':
    case 'fyllnadsinbetalning':
    case 'kvarskatt':
      return '/skattekonto'
    case 'rot_rut_begaran':
      return '/invoices/rot-rut'
    case 'inkomstdeklaration_ef':
    case 'inkomstdeklaration_ab':
    case 'inkomstdeklaration_ekonomisk_forening':
    case 'inkomstdeklaration_ideell_forening': {
      const prepared = entityType && filesIncomeReturn(entityType)
      if (!prepared) return DEADLINES_PATH
      const year = fiscalYear()
      const report = `/reports/${INCOME_RETURN_REPORT[prepared]}`
      return year ? `${report}?${withReportState(new URLSearchParams(), { fromDate: year.period_start, toDate: year.period_end })}` : report
    }
    case 'arsredovisning':
    case 'arsredovisning_ekonomisk_forening':
      return entityType && preparesArsredovisning(entityType) ? yearEnd('/bookkeeping/year-end/arsredovisning') : DEADLINES_PATH
    case 'forenklat_arsbokslut':
      return entityType && preparesForenklatArsbokslut(entityType) ? yearEnd('/bookkeeping/year-end/forenklat-arsbokslut') : DEADLINES_PATH
    default:
      return DEADLINES_PATH
  }
}
