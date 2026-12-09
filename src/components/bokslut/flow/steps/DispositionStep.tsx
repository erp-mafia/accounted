'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { AttnLine, ATTN_ACTION_CLASS } from '@/components/ui/attn-line'
import { Textarea } from '@/components/ui/textarea'
import type { AnnualReportProfile } from '@/lib/bokslut/arsredovisning/compliance-types'
import { NO_DIVIDEND_DISPOSITION_TEXT } from '@/lib/bokslut/arsredovisning/disposition-text'
import { dispositionDraft, storedDispositionText } from '@/lib/bokslut/arsredovisning/flow/disposition'
import { cashAtYearEnd } from '@/lib/bokslut/arsredovisning/flow/key-figures'
import { cn, formatCurrency, formatRowAmount } from '@/lib/utils'
import { useAnnualReportFlow } from '../flow-context'
import { FlowSaveNote, FlowUnitInput, formatAmountField, parseAmountField, useFieldDraft } from '../fields'
import { FlowFooter, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'
import { FlowQuestion, YesNo } from '../questions'
import { useFlowSave } from '../use-flow-save'

/** Answered in place on this step: the proposal's text and the prudence rule. */
const ANSWERED_HERE: ReadonlySet<string> = new Set(['AR-MANAGEMENT-DISPOSITION', 'AR-DIVIDEND-PRUDENCE-UNCONFIRMED'])
/** Said beside the dividend as it is typed, so not again at the top. */
const SAID_BESIDE_DIVIDEND = 'AR-DIVIDEND-EXCEEDS-EQUITY'

/** A dividend typed into the field: none for empty or 0, nothing below zero. */
function parseDividendField(text: string): number | null | undefined {
  const value = parseAmountField(text)
  if (value === undefined || value === null) return value
  if (value < 0) return undefined
  return value === 0 ? null : value
}

/** The text field takes the cursor as it opens. */
const focusOnMount = (node: HTMLTextAreaElement | null) => node?.focus()

/** One line of the disposition: what it is, then its amount (or the field for it). */
function AmountLine({
  label,
  children,
  total,
  className,
}: {
  label: React.ReactNode
  children: React.ReactNode
  total?: boolean
  className?: string
}) {
  return (
    <div
      className={cn(
        'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b-hairline px-3 py-2.5 text-sm',
        total && 'border-t-total font-semibold text-strong',
        className,
      )}
    >
      <div className="min-w-0">{label}</div>
      <div className="whitespace-nowrap text-right tabular-nums">{children}</div>
    </div>
  )
}

/**
 * Steg 5, Resultatdisposition: the fritt eget kapital at the årsstämma's
 * disposal and the board's proposal for it, as the report prints them. Only
 * the dividend is typed; what is carried forward and the sentence follow it
 * (disposition.ts), and a text of the board's own stays as written. With a
 * dividend the prudence rule is asked beside it. Saves go through the routes
 * the one-page årsredovisning saves with.
 */
export function DispositionStep() {
  const t = useTranslations('annualReportFlow.disposition')
  const tStudio = useTranslations('annualReportStudio')
  const { report, compliance, issues, tried, canWrite, lockedTitle, lockingVersion } = useAnnualReportFlow()
  const { saving, inFlight, saveCompliance, saveNarrative } = useFlowSave({ failedTitle: t('save_failed') })
  const [editingText, setEditingText] = React.useState(false)
  // A registered årsredovisning is frozen (the narrative route refuses it), as on Noter and Förvaltningsberättelse.
  const editable = canWrite && lockingVersion?.status !== 'registered'

  const amounts = report.forvaltningsberattelse.resultatdisposition_amounts
  const sent = inFlight.narrative
  const profile: AnnualReportProfile = { ...compliance.profile, ...inFlight.compliance }
  // The saved dividend, or the one on its way.
  const storedDividend = sent.proposed_dividend !== undefined ? (sent.proposed_dividend ?? 0) : amounts.proposed_dividend
  const dividendField = useFieldDraft<number>({
    value: storedDividend > 0 ? storedDividend : null,
    parse: parseDividendField,
    format: formatAmountField,
    onCommit: (value) => saveNarrative({ proposed_dividend: value }),
  })
  // The table and the text follow the dividend as it is typed, while it reads as one.
  const dividend = dividendField.current === undefined ? storedDividend : (dividendField.current ?? 0)
  // A text on its way back to the generated sentence reads as one.
  const reportText =
    sent.resultatdisposition !== undefined
      ? (sent.resultatdisposition ?? NO_DIVIDEND_DISPOSITION_TEXT)
      : report.forvaltningsberattelse.resultatdisposition
  const draft = dispositionDraft({ total: amounts.total, dividend, reportText })
  const textField = useFieldDraft<string>({
    value: draft.text,
    parse: (text) => text,
    format: (text) => text,
    onCommit: (text) => saveNarrative({ resultatdisposition: storedDispositionText(text ?? '') }),
  })
  // The text stays open while it is not stored: on its way, or refused and kept as typed.
  const textOpen = editable && (editingText || textField.editing)
  // A refused save stays in its field as typed: what the page shows is not stored.
  const unsaved = dividendField.failed || textField.failed

  const cash = cashAtYearEnd(report.balansrakning.assets)
  const lockTitle = editable ? undefined : lockedTitle
  const stepIssues = issues.disposition
  const prudenceHelp = tStudio('dividend_prudence_description', { dividend, equity: amounts.total })

  return (
    <div className="space-y-6">
      <FlowStepHead step="disposition" lead={t('lead')} />
      <FlowStepIssues issues={stepIssues.deviations.filter((issue) => issue.code !== SAID_BESIDE_DIVIDEND)} />

      <FlowSection title={t('available_title')}>
        <div data-ph-mask="">
          <AmountLine label={t('retained_earnings')}>{formatRowAmount(amounts.retained_earnings)}</AmountLine>
          {amounts.share_premium_reserve !== 0 ? (
            <AmountLine label={t('share_premium_reserve')}>{formatRowAmount(amounts.share_premium_reserve)}</AmountLine>
          ) : null}
          <AmountLine label={t('current_year_result')}>{formatRowAmount(amounts.current_year_result)}</AmountLine>
          <AmountLine label={t('total')} total>
            {formatRowAmount(amounts.total)}
          </AmountLine>
        </div>
      </FlowSection>

      <FlowSection title={t('proposal_title')}>
        <div data-ph-mask="">
          <AmountLine label={<label htmlFor="ar-flow-dividend">{t('dividend')}</label>} className="py-1.5">
            <FlowUnitInput
              id="ar-flow-dividend"
              {...dividendField.field}
              placeholder="0"
              disabled={!editable}
              title={lockTitle}
            />
          </AmountLine>
          <AmountLine label={t('carried_forward')}>{formatRowAmount(draft.carriedForward)}</AmountLine>
          <AmountLine label={t('total')} total>
            {formatRowAmount(amounts.total)}
          </AmountLine>
        </div>
        {dividendField.invalid ? <AttnLine>{t('dividend_invalid')}</AttnLine> : null}
        {draft.exceedsFreeEquity ? <AttnLine>{t('exceeds', { total: formatCurrency(amounts.total) })}</AttnLine> : null}

        <div className="rounded-lg border-hairline bg-secondary/35 px-3.5 py-3">
          <p className="text-xs font-medium text-muted-foreground">{t('text_title')}</p>
          {textOpen ? (
            <Textarea
              ref={focusOnMount}
              {...textField.field}
              rows={3}
              maxLength={2000}
              aria-label={t('text_label')}
              className="mt-1.5"
            />
          ) : (
            <p className="mt-0.5 text-[13px] leading-5 text-pretty text-foreground" data-ph-mask="">
              {draft.text}
            </p>
          )}
          {editable ? (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <button
                type="button"
                className={ATTN_ACTION_CLASS}
                onClick={() => {
                  if (!textOpen) {
                    setEditingText(true)
                    return
                  }
                  // Saved here as well as on leaving the field: a click does not move the focus everywhere.
                  // The text closes once it is stored (textOpen); a refused one stays open as typed.
                  setEditingText(false)
                  void textField.commit()
                }}
              >
                {textOpen ? t('text_done') : t('text_edit')}
              </button>
              {draft.ownText ? (
                <>
                  <button
                    type="button"
                    className={ATTN_ACTION_CLASS}
                    onClick={() => {
                      textField.discard()
                      setEditingText(false)
                      void saveNarrative({ resultatdisposition: null })
                    }}
                  >
                    {t('text_reset')}
                  </button>
                  <span className="text-muted-foreground">{t('text_own')}</span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </FlowSection>

      {dividend > 0 ? (
        <FlowSection title={t('prudence_title')} className="animate-fade-in">
          <div>
            <FlowQuestion
              question={tStudio('dividend_prudence')}
              help={cash === null ? prudenceHelp : `${prudenceHelp} ${t('prudence_cash', { amount: formatCurrency(cash) })}`}
              unanswered={tried.has('disposition') && profile.dividend_prudence_confirmed === null}
              answer={
                <YesNo
                  value={profile.dividend_prudence_confirmed}
                  onChange={(value) => void saveCompliance({ dividend_prudence_confirmed: value })}
                  label={tStudio('dividend_prudence')}
                  disabled={!editable}
                  title={lockTitle}
                />
              }
            />
          </div>
          {profile.dividend_prudence_confirmed === false ? <AttnLine>{t('prudence_no')}</AttnLine> : null}
        </FlowSection>
      ) : null}

      <FlowStepQuestions step="disposition" issues={stepIssues.questions.filter((issue) => !ANSWERED_HERE.has(issue.code))} />

      <FlowFooter
        step="disposition"
        note={editable ? <FlowSaveNote saving={saving} failed={unsaved} label={t('saves_itself')} /> : undefined}
        disabled={saving || dividendField.invalid || unsaved}
      />
    </div>
  )
}
