'use client'

import { useTranslations } from 'next-intl'
import { incomeStatementKeyRows } from '@/lib/bokslut/arsredovisning/flow/key-figures'
import type { StatementRow } from '@/lib/bokslut/arsredovisning/types'
import { COMPARISON_YEAR_MISSING_CODE } from '@/lib/bokslut/arsredovisning/workflow-steps'
import { formatCurrency } from '@/lib/utils'
import { ComparisonFiguresEditor } from '../ComparisonFiguresEditor'
import { useAnnualReportFlow } from '../flow-context'
import { SIE_IMPORT_HREF } from '../links'
import { FlowFigures, FlowFooter, FlowStepHead, FlowStepIssues, FlowStepQuestions, type FlowFigure } from '../parts'
import { StatementAccountsTable } from '../StatementAccounts'

const PERCENT = new Intl.NumberFormat('sv-SE', {
  style: 'percent',
  maximumFractionDigits: 1,
  signDisplay: 'exceptZero',
})

/** Steg 2: the resultaträkning as it prints, both years, read-only. */
export function IncomeStatementStep() {
  const t = useTranslations('annualReportFlow')
  const { report, issues, canWrite } = useAnnualReportFlow()
  const rows = report.resultatrakning
  const year = report.fiscal_period.name
  const previousYear = report.previous_period?.name ?? null

  const figure = (label: string, row: StatementRow | undefined, withChange = false): FlowFigure | null => {
    if (!row || row.current === null) return null
    const previous = row.previous
    let note: string | undefined
    if (previousYear && previous !== null) {
      note =
        withChange && previous !== 0
          ? t('income_statement.change_against', {
              change: PERCENT.format((row.current - previous) / Math.abs(previous)),
              year: previousYear,
            })
          : t('figure_previous', { year: previousYear, amount: formatCurrency(previous) })
    }
    return { label, amount: formatCurrency(row.current), note }
  }

  const key = incomeStatementKeyRows(rows)
  const figures = [
    figure(t('income_statement.figure_revenue'), key.revenue, true),
    figure(t('income_statement.figure_operating'), key.operatingResult),
    figure(t('income_statement.figure_result'), key.result),
  ].filter((item): item is FlowFigure => item !== null)

  return (
    <div className="space-y-6">
      <FlowStepHead step="income_statement" lead={t('income_statement.lead', { year })} />
      {figures.length > 0 ? <FlowFigures figures={figures} /> : null}
      <FlowStepIssues
        issues={issues.income_statement.deviations}
        actionFor={({ code }) =>
          code === COMPARISON_YEAR_MISSING_CODE && canWrite
            ? { label: t('overview_years.import'), href: SIE_IMPORT_HREF }
            : undefined
        }
      />
      <FlowStepQuestions step="income_statement" issues={issues.income_statement.questions} />
      <StatementAccountsTable list="income_statement" rows={rows} currentYear={year} previousYear={previousYear} />
      <ComparisonFiguresEditor statement="income_statement" />
      <FlowFooter step="income_statement" note={t('income_statement.footer_note')} />
    </div>
  )
}
