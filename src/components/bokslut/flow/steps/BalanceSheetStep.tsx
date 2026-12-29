'use client'

import { useTranslations } from 'next-intl'
import { formatCurrency } from '@/lib/utils'
import { CASH_FLOW_ANSWERED_HERE, CashFlowSection } from '../CashFlowSection'
import { ComparisonFiguresEditor } from '../ComparisonFiguresEditor'
import { useAnnualReportFlow } from '../flow-context'
import { FlowFigures, FlowFooter, FlowOkLine, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions, type FlowFigure } from '../parts'
import { StatementAccountsTable } from '../StatementAccounts'
import { useFlowSave } from '../use-flow-save'

const SOLIDITY = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 })

/**
 * Steg 3: the balansräkning as it prints, both years, read-only; under K3
 * the kassaflödesanalys and the choice to leave it out (CashFlowSection).
 */
export function BalanceSheetStep() {
  const t = useTranslations('annualReportFlow')
  const { report, issues } = useAnnualReportFlow()
  // The approval waits for a choice on its way (CashFlowSection).
  const { saving } = useFlowSave({ failedTitle: t('balance_sheet.cash_flow.save_failed') })
  const notAnsweredHere = (issue: { code: string }) => !CASH_FLOW_ANSWERED_HERE.has(issue.code)
  const br = report.balansrakning
  const year = report.fiscal_period.name
  const previousYear = report.previous_period?.name ?? null
  const previousNote = (amount: number | null | undefined) =>
    previousYear && amount !== null && amount !== undefined
      ? t('figure_previous', { year: previousYear, amount: formatCurrency(amount) })
      : undefined

  const equity = br.equity_liabilities.find((row) => row.semantic_key === 'balance_sheet_equity_total')
  // Soliditet as the flerårsöversikt states it (build-data.ts), not worked out again here.
  // Its last two rows are the year and the comparison year: a name can be shared with an older year.
  const overview = report.forvaltningsberattelse.flerarsoversikt.filter((row) => !row.stated)
  const solidity = overview.at(-1)?.soliditet_pct ?? null
  const previousSolidity = previousYear ? overview.at(-2)?.soliditet_pct ?? null : null

  const figures: FlowFigure[] = [
    { label: t('balance_sheet.figure_assets'), amount: formatCurrency(br.total_assets), note: previousNote(br.total_assets_previous) },
  ]
  if (equity && equity.current !== null) {
    figures.push({ label: t('balance_sheet.figure_equity'), amount: formatCurrency(equity.current), note: previousNote(equity.previous) })
  }
  if (solidity !== null) {
    figures.push({
      label: t('balance_sheet.figure_solidity'),
      amount: `${SOLIDITY.format(solidity)} %`,
      note:
        previousYear && previousSolidity !== null
          ? t('figure_previous', { year: previousYear, amount: `${SOLIDITY.format(previousSolidity)} %` })
          : undefined,
    })
  }

  const balances =
    br.total_assets === br.total_equity_liabilities &&
    (br.total_assets_previous ?? null) === (br.total_equity_liabilities_previous ?? null)

  return (
    <div className="space-y-6">
      <FlowStepHead step="balance_sheet" lead={t('balance_sheet.lead', { date: report.fiscal_period.period_end })} />
      <FlowFigures figures={figures} />
      <FlowStepIssues issues={issues.balance_sheet.deviations.filter(notAnsweredHere)} />
      <FlowStepQuestions step="balance_sheet" issues={issues.balance_sheet.questions.filter(notAnsweredHere)} />
      <FlowSection title={t('balance_sheet.assets')}>
        <StatementAccountsTable list="assets" rows={br.assets} currentYear={year} previousYear={previousYear} />
      </FlowSection>
      <FlowSection title={t('balance_sheet.equity_liabilities')}>
        <StatementAccountsTable list="equity_liabilities" rows={br.equity_liabilities} currentYear={year} previousYear={previousYear} />
      </FlowSection>
      {balances ? <FlowOkLine>{t('balance_sheet.balances', { amount: formatCurrency(br.total_assets) })}</FlowOkLine> : null}
      <ComparisonFiguresEditor statement="balance_sheet" />
      <CashFlowSection />
      <FlowFooter step="balance_sheet" note={t('income_statement.footer_note')} disabled={saving} />
    </div>
  )
}
