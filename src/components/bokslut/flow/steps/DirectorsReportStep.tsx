'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  PREVIOUS_YEAR_EQUITY_UNSTATED_CODE,
  PREVIOUS_YEAR_EQUITY_UNTIED_CODE,
} from '@/lib/bokslut/arsredovisning/balance-file-equity'
import { EQUITY_REQUIREMENT_ID } from '@/lib/bokslut/arsredovisning/equity-kinds'
import {
  DIRECTORS_REPORT_TEXT_CODES,
  DIRECTORS_REPORT_TEXT_MAX_LENGTH,
  importantEventSuggestions,
  isDirectorsReportTextCode,
  withImportantEventWithin,
} from '@/lib/bokslut/arsredovisning/flow/directors-report-text'
import { requiredQuestions } from '@/lib/bokslut/arsredovisning/flow/issues'
import {
  k3EquityEntries,
  k3QuestionAnchor,
  k3QuestionFor,
  k3Questions,
  k3TextShown,
  k3TextsNotAsked,
} from '@/lib/bokslut/arsredovisning/flow/k3-questions'
import { DirectorsReportMust, EquityTable, OverviewTable } from '../directors-report-parts'
import { useAnnualReportFlow } from '../flow-context'
import { useK3Answers, useK3EquityAnswers, useStatedEquity } from '../k3-answers'
import {
  K3EquityQuestions,
  K3PreviousEquity,
  K3Question,
  PREVIOUS_EQUITY_ANCHOR,
  scrollToAnchor,
} from '../k3-questions'
import { useNarrativeSave, usePickedAnswers, useSavedField, type SavedField } from '../notes-report-save'
import { OverviewYearsPanel, useOverviewYearForm } from '../OverviewYearsPanel'
import { FlowFooter, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'

const FIELD_NOTE = 'text-xs leading-[18px] text-muted-foreground'

/**
 * Steg 7, Förvaltningsberättelse: the one step where the company writes
 * itself. What the business does and the year's väsentliga händelser save
 * as they are typed (the narrative route the one-page årsredovisning saves
 * through); the rest of the förvaltningsberättelse is shown as it prints:
 * the flerårsöversikt (in kronor or tkr, with the years that are not in the
 * books entered by hand), förändring av eget kapital and the
 * resultatdisposition from steg 5. A K3 year asks here what its disclosure
 * questions add to the förvaltningsberättelse (flow/k3-questions.ts), and
 * under förändring av eget kapital the K3 equity questions, all saved as
 * they are answered. Approving records the confirmation the one-page
 * "Bekräfta" records (the shell's approveAndContinue).
 */
export function DirectorsReportStep() {
  const t = useTranslations('annualReportFlow.directors_report')
  const tK3 = useTranslations('annualReportFlow.k3_questions')
  const tYears = useTranslations('annualReportFlow.overview_years')
  const { report, compliance, issues, tried, canWrite, lockedTitle, lockingVersion, readFailed, goTo } = useAnnualReportFlow()
  const { save, saving } = useNarrativeSave()
  const disclosures = report.disclosures
  const k3 = useK3Answers(disclosures.disclosure_answers)
  const equity = useK3EquityAnswers(disclosures.equity_movement_overrides, disclosures.equity_statement_separate ?? false)
  const statedPosts = report.equity_specification?.previous?.balance_file?.posts ?? []
  const stated = useStatedEquity(disclosures.previous_year_equity_movements, statedPosts)
  const fb = report.forvaltningsberattelse
  const editable = canWrite && lockingVersion?.status !== 'registered'
  const lockTitle = editable ? undefined : lockedTitle

  const description = useSavedField(fb.description, (value) => save({ description: value }))
  const events = useSavedField(fb.important_events, (value) => save({ important_events: value }))
  // The switch shows the last pick until the report reads it; a refused one shows what is stored.
  const { picked, pick, undo } = usePickedAnswers<'tkr', boolean>()
  const thousands = picked.tkr ?? fb.flerarsoversikt_tkr ?? false
  const overviewYears = compliance.overview_years ?? null
  const yearForm = useOverviewYearForm(overviewYears)
  // The events text a suggestion did not fit into: said under the suggestions until the text changes.
  const [noRoomIn, setNoRoomIn] = useState<string | null>(null)

  const required = new Set(requiredQuestions(issues.directors_report).map((issue) => issue.code))
  const missing = (code: string) => tried.has('directors_report') && required.has(code)
  const office = report.company.registered_office?.trim() ?? ''
  // K3: the questions for the förvaltningsberättelse, asked in their section;
  // what prints of the matrix without a question here is shown as it prints.
  const isK3 = report.accounting_framework === 'k3'
  const k3Evaluations = isK3 ? report.k3_disclosures : undefined
  const k3Asked = k3Questions(k3Evaluations, 'management_report')
  const k3Texts = k3TextsNotAsked(report.k3_forvaltningsberattelse, k3Asked)
  const equityEvaluation = k3Evaluations?.find((evaluation) => evaluation.id === EQUITY_REQUIREMENT_ID)
  const equityEntries = k3EquityEntries(report.equity_specification?.current ?? null, disclosures.equity_movement_overrides ?? {})
  // The equity verifikat are classified under Förändring av eget kapital.
  const k3AskedCodes = new Set([
    ...k3Asked.map((evaluation) => evaluation.code),
    ...(isK3 && equityEntries.classify.length > 0 && equityEvaluation ? [equityEvaluation.code] : []),
  ])
  const listed = issues.directors_report.questions.filter(
    (issue) => !isDirectorsReportTextCode(issue.code) && !k3AskedCodes.has(issue.code),
  )
  const showStated = isK3 && equity.separate
  // The K3 texts on screen: each question's where its answer takes one, and the equity comment.
  const k3Shown = [
    ...k3Asked.filter((evaluation) => k3TextShown(evaluation, k3.answerOf(evaluation.id))).map((evaluation) => evaluation.id),
    ...(isK3 ? [EQUITY_REQUIREMENT_ID] : []),
  ]
  const k3Dirty = k3.dirtyIn(k3Shown) || (showStated && stated.dirty)
  const k3Failed = k3.failedIn(k3Shown) || (showStated && stated.failed)

  const setThousandsAndSave = (next: boolean) => {
    const n = pick('tkr', next)
    void save({ flerarsoversikt_tkr: next }).then((ok) => {
      if (!ok) undo('tkr', n)
    })
  }

  const textField = (field: SavedField, id: string, code: string, rows: number, placeholder?: string) => (
    <>
      <Textarea
        id={id}
        value={field.value}
        onChange={(event) => field.setValue(event.target.value)}
        onBlur={() => void field.flush()}
        placeholder={placeholder}
        disabled={!editable}
        title={lockTitle}
        rows={rows}
        maxLength={DIRECTORS_REPORT_TEXT_MAX_LENGTH}
        aria-required="true"
        className="min-h-0"
        data-ph-mask=""
      />
      {missing(code) ? <div className="text-xs font-medium text-attn">{t('text_missing')}</div> : null}
    </>
  )

  return (
    <div className="space-y-6">
      <FlowStepHead step="directors_report" lead={t('lead')} />

      <div className="grid border-t-hairline border-b-hairline sm:grid-cols-3 sm:gap-6">
        <DirectorsReportMust done={Boolean(office)} title={t('musts.office')}>
          {office ? t('musts.office_done', { office }) : t('musts.office_todo')}
        </DirectorsReportMust>
        <DirectorsReportMust done={Boolean(description.value.trim())} title={t('musts.description')}>
          {description.value.trim() ? t('musts.done') : t('musts.description_todo')}
        </DirectorsReportMust>
        <DirectorsReportMust done={Boolean(events.value.trim())} title={t('musts.events')}>
          {events.value.trim() ? t('musts.done') : t('musts.events_todo')}
        </DirectorsReportMust>
      </div>

      <FlowStepIssues
        issues={issues.directors_report.deviations}
        // K3: the comparison year's changes in equity are stated under Förändring av eget kapital
        // (flow/issues.ts places them here), and an answer that stops the document is changed at its question.
        actionFor={(issue) => {
          if (issue.code === PREVIOUS_YEAR_EQUITY_UNSTATED_CODE || issue.code === PREVIOUS_YEAR_EQUITY_UNTIED_CODE) {
            return { label: t('equity.previous_action'), onClick: () => scrollToAnchor(PREVIOUS_EQUITY_ANCHOR) }
          }
          const asked = k3QuestionFor(k3Asked, issue.code)
          return asked
            ? { label: tK3('to_question'), onClick: () => scrollToAnchor(k3QuestionAnchor(asked.id)) }
            : undefined
        }}
      />

      <FlowSection title={t('business')}>
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
            <label htmlFor="ar-flow-description" className="text-[13px] font-medium text-strong">
              {t('description_label')}
            </label>
            <span className={FIELD_NOTE}>{t('description_hint')}</span>
          </div>
          {textField(description, 'ar-flow-description', DIRECTORS_REPORT_TEXT_CODES.description, 3)}
        </div>
        <div className="space-y-1.5 pt-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
            <label htmlFor="ar-flow-events" className="text-[13px] font-medium text-strong">
              {t('events_label')}
            </label>
            <span className={FIELD_NOTE}>{t('events_hint')}</span>
          </div>
          {textField(events, 'ar-flow-events', DIRECTORS_REPORT_TEXT_CODES.important_events, 3, t('events_placeholder'))}
          {editable ? (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {importantEventSuggestions(events.value).map((suggestion) => (
                <Button
                  key={suggestion}
                  variant="outline"
                  size="toolbar"
                  onClick={() => {
                    // Past the limit the save would be refused: the text stays as it is and the step says why.
                    const next = withImportantEventWithin(events.value, suggestion)
                    if (next === null) setNoRoomIn(events.value)
                    else events.setValue(next)
                  }}
                >
                  <PlusIcon className="h-4 w-4" aria-hidden="true" />
                  {t(`suggestions.${suggestion}`)}
                </Button>
              ))}
            </div>
          ) : null}
          {editable && noRoomIn === events.value ? (
            <div role="status" className="text-xs font-medium text-attn">
              {t('suggestion_too_long', { max: DIRECTORS_REPORT_TEXT_MAX_LENGTH })}
            </div>
          ) : null}
        </div>
        {fb.kontrollbalans_required ? <AttnLine tone="info">{t('control_balance')}</AttnLine> : null}
        <AttnLine tone="info" className="pt-1">
          {t('public')}
        </AttnLine>
      </FlowSection>

      <FlowSection
        title={t('overview.title')}
        right={
          <label className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <Switch
              checked={thousands}
              onCheckedChange={setThousandsAndSave}
              disabled={!editable || saving}
              aria-label={t('overview.in_thousands')}
            />
            {t('overview.in_thousands')}
          </label>
        }
      >
        {fb.flerarsoversikt.length > 0 ? (
          <OverviewTable rows={fb.flerarsoversikt} thousands={thousands} />
        ) : (
          <p className={FIELD_NOTE}>{t('overview.empty')}</p>
        )}
        <p className={FIELD_NOTE}>{t(fb.flerarsoversikt.some((row) => row.stated) ? 'overview.note_stated' : 'overview.note')}</p>
        {overviewYears ? (
          <OverviewYearsPanel
            state={overviewYears}
            form={yearForm}
            k3={isK3}
            thousands={thousands}
            canWrite={canWrite}
            lockedTitle={lockedTitle}
            registered={lockingVersion?.status === 'registered'}
            stale={readFailed}
            onSave={(patch) => save({ flerarsoversikt_years: patch })}
          />
        ) : null}
      </FlowSection>

      <FlowSection
        title={t('equity.title')}
        right={
          // K3 punkt 3.10: in the förvaltningsberättelse, or a statement of its own.
          isK3 ? (
            <label className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Switch
                checked={equity.separate}
                onCheckedChange={equity.setSeparate}
                disabled={!editable || saving}
                aria-label={t('equity.separate_label')}
              />
              {t('equity.separate_switch')}
            </label>
          ) : undefined
        }
      >
        <EquityTable specification={report.equity_specification} legacy={fb.egen_kapital_changes} />
        {report.equity_specification?.placement === 'separate_statement' ? (
          <p className={FIELD_NOTE}>{t('equity.separate')}</p>
        ) : null}
        {isK3 ? (
          <K3EquityQuestions
            entries={equityEntries}
            evaluation={equityEvaluation}
            k3={k3}
            equity={equity}
            editable={editable}
            lockTitle={lockTitle}
            tried={tried.has('directors_report')}
          />
        ) : null}
        {showStated ? (
          <K3PreviousEquity
            specification={report.equity_specification}
            stated={stated}
            storedPosts={disclosures.previous_year_equity_movements ?? {}}
            editable={editable}
            lockTitle={lockTitle}
          />
        ) : null}
      </FlowSection>

      <FlowSection
        title={t('disposition.title')}
        right={
          <Button variant="ghost" size="toolbar" onClick={() => goTo('disposition')}>
            {t('disposition.change')}
          </Button>
        }
      >
        <div className="whitespace-pre-line text-[13px] leading-5 text-pretty" data-ph-mask="">
          {fb.resultatdisposition}
        </div>
      </FlowSection>

      {k3Texts.length > 0 || k3Asked.length > 0 ? (
        <FlowSection title={t('k3.title')}>
          {k3Asked.length > 0 ? (
            <div>
              {k3Asked.map((evaluation) => (
                <K3Question
                  key={evaluation.id}
                  evaluation={evaluation}
                  k3={k3}
                  editable={editable}
                  lockTitle={lockTitle}
                  tried={tried.has('directors_report')}
                />
              ))}
            </div>
          ) : null}
          {k3Texts.length > 0 ? (
            <div className="space-y-3" data-ph-mask="">
              {k3Texts.map((item, i) => (
                <div key={`${item.concept ?? item.heading}-${i}`}>
                  <div className="text-[13px] font-medium text-strong">{item.heading}</div>
                  <div className="whitespace-pre-line text-[13px] leading-5 text-pretty">{item.text}</div>
                </div>
              ))}
            </div>
          ) : null}
        </FlowSection>
      ) : null}

      <FlowStepQuestions step="directors_report" issues={listed} />

      <FlowFooter
        step="directors_report"
        disabled={saving || description.dirty || events.dirty || k3Dirty || yearForm.editing !== null}
        note={
          showStated && stated.blocked.length > 0
            ? t('equity.previous_blocked')
            : description.failed || events.failed || k3Failed
              ? t('not_saved')
              : saving || description.dirty || events.dirty || k3Dirty
                ? t('saving')
                : yearForm.editing !== null
                  ? tYears('save_first')
                  : undefined
        }
      />
    </div>
  )
}
