'use client'

import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { cashFlowHasPreviousYear, cashFlowStatementRows } from '@/lib/bokslut/arsredovisning/flow/cash-flow'
import { k3CashFlowInput } from '@/lib/bokslut/ixbrl/k3-adapters'
import { useAnnualReportFlow } from './flow-context'
import { FlowSaveNote } from './fields'
import { FlowSection } from './parts'
import { FlowQuestion, YesNo } from './questions'
import { StatementTable } from './StatementTable'
import { useFlowSave } from './use-flow-save'

/**
 * Said and answered in place here: the confirmation a left-out statement
 * needs, and a choice to leave it out that the law does not let the company
 * make.
 */
export const CASH_FLOW_ANSWERED_HERE: ReadonlySet<string> = new Set([
  'AR-K3-CASHFLOW-CONFIRMATION-MISSING',
  'AR-K3-CASHFLOW-REQUIRED',
])

/**
 * K3: the kassaflödesanalys (K3 kapitel 7) as the document prints it, both
 * years, and the choice to leave it out where the law lets the company
 * choose (ÅRL 2 kap. 1 §, cash-flow-omission.ts). Saved through the route
 * the one-page årsredovisning saves the same choice with.
 */
export function CashFlowSection() {
  const t = useTranslations('annualReportFlow.balance_sheet.cash_flow')
  const tNotes = useTranslations('annualReportNotes')
  const { report, tried, canWrite, lockedTitle, lockingVersion } = useAnnualReportFlow()
  const { saving, inFlight, saveNarrative } = useFlowSave({ failedTitle: t('save_failed') })
  const omission = report.kassaflodesanalys_omission
  if (report.accounting_framework !== 'k3' || !omission) return null

  // A registered årsredovisning is frozen (the narrative route refuses it).
  const editable = canWrite && lockingVersion?.status !== 'registered'
  const lockTitle = editable ? undefined : lockedTitle
  // The saved choice, or the one on its way.
  const sent = inFlight.narrative
  const requested = sent.omit_kassaflodesanalys ?? report.disclosures.omit_kassaflodesanalys
  const confirmed = sent.kassaflodesanalys_omission_confirmed ?? report.disclosures.kassaflodesanalys_omission_confirmed
  const cashFlow = k3CashFlowInput(report)
  const choice = omission.rule !== 'forbidden'

  return (
    <FlowSection title={t('title')}>
      {cashFlow ? (
        // The labels are the statement's Swedish ones, with long compounds
        // (finansieringsverksamheten): they break rather than widen the
        // table past a phone's width.
        <div lang="sv" className="hyphens-auto [overflow-wrap:anywhere]">
          <StatementTable
            rows={cashFlowStatementRows(cashFlow)}
            currentYear={report.fiscal_period.name}
            previousYear={cashFlowHasPreviousYear(cashFlow) ? (report.previous_period?.name ?? null) : null}
          />
        </div>
      ) : (
        <p className="text-[13px] text-muted-foreground">{omission.omitted ? t('omitted') : t('missing')}</p>
      )}

      {choice ? (
        <div>
          <FlowQuestion
            question={t('include_question')}
            help={omission.rule === 'allowed' ? t('include_help_allowed') : t('include_help_unknown')}
            answer={
              <YesNo
                value={!requested}
                onChange={(include) => void saveNarrative({ omit_kassaflodesanalys: !include })}
                label={t('include_question')}
                disabled={!editable}
                title={lockTitle}
              />
            }
          />
          {omission.rule === 'requires_confirmation' && requested ? (
            <FlowQuestion
              question={t('confirm_question')}
              help={t('confirm_help')}
              unanswered={tried.has('balance_sheet') && !confirmed}
              answer={
                <YesNo
                  value={confirmed}
                  onChange={(value) => void saveNarrative({ kassaflodesanalys_omission_confirmed: value })}
                  label={t('confirm_question')}
                  disabled={!editable}
                  title={lockTitle}
                />
              }
            />
          ) : null}
        </div>
      ) : (
        <>
          <p className="text-[13px] text-muted-foreground">
            {tNotes(omission.required_by_form ? 'cashflow_required_by_form' : 'cashflow_forbidden')}
          </p>
          {/* A choice saved before the company became a större företag is not
              honoured; it can be withdrawn here. */}
          {requested ? (
            <AttnLine
              action={
                editable
                  ? { label: t('withdraw'), onClick: () => void saveNarrative({ omit_kassaflodesanalys: false }) }
                  : undefined
              }
            >
              {t('requested_not_honoured')}
            </AttnLine>
          ) : null}
        </>
      )}

      {editable && (choice || requested) ? (
        <div className="text-xs text-muted-foreground">
          <FlowSaveNote saving={saving} label={t('saves_itself')} />
        </div>
      ) : null}
    </FlowSection>
  )
}
