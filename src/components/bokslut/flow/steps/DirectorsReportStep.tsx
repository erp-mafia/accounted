'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  DIRECTORS_REPORT_TEXT_CODES,
  DIRECTORS_REPORT_TEXT_MAX_LENGTH,
  importantEventSuggestions,
  isDirectorsReportTextCode,
  openK3ManagementReportQuestions,
  withImportantEventWithin,
} from '@/lib/bokslut/arsredovisning/flow/directors-report-text'
import { requiredQuestions } from '@/lib/bokslut/arsredovisning/flow/issues'
import { DirectorsReportMust, EquityTable, OverviewTable } from '../directors-report-parts'
import { useAnnualReportFlow } from '../flow-context'
import { useNarrativeSave, usePickedAnswers, useSavedField, type SavedField } from '../notes-report-save'
import { FlowFooter, FlowSection, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'

const FIELD_NOTE = 'text-xs leading-[18px] text-muted-foreground'

/**
 * Steg 7, Förvaltningsberättelse: the one step where the company writes
 * itself. What the business does and the year's väsentliga händelser save
 * as they are typed (the narrative route the one-page årsredovisning saves
 * through); the rest of the förvaltningsberättelse is shown as it prints:
 * the flerårsöversikt (in kronor or tkr), förändring av eget kapital, the
 * resultatdisposition from steg 5 and, for K3, the texts its disclosure
 * questions add. Approving records the confirmation the one-page "Bekräfta"
 * records (the shell's approveAndContinue).
 */
export function DirectorsReportStep() {
  const t = useTranslations('annualReportFlow.directors_report')
  const { report, issues, tried, canWrite, lockedTitle, lockingVersion, goTo } = useAnnualReportFlow()
  const { save, saving } = useNarrativeSave()
  const fb = report.forvaltningsberattelse
  const editable = canWrite && lockingVersion?.status !== 'registered'
  const lockTitle = editable ? undefined : lockedTitle

  const description = useSavedField(fb.description, (value) => save({ description: value }))
  const events = useSavedField(fb.important_events, (value) => save({ important_events: value }))
  // The switch shows the last pick until the report reads it; a refused one shows what is stored.
  const { picked, pick, undo } = usePickedAnswers<'tkr', boolean>()
  const thousands = picked.tkr ?? fb.flerarsoversikt_tkr ?? false
  // The events text a suggestion did not fit into: said under the suggestions until the text changes.
  const [noRoomIn, setNoRoomIn] = useState<string | null>(null)

  const required = new Set(requiredQuestions(issues.directors_report).map((issue) => issue.code))
  const missing = (code: string) => tried.has('directors_report') && required.has(code)
  const office = report.company.registered_office?.trim() ?? ''
  const k3Texts = report.k3_forvaltningsberattelse ?? []
  // K3 questions for the förvaltningsberättelse are answered with the other K3 questions in steg 6:
  // counted in the K3 section, which leads there, and not listed again among the questions.
  const k3Open = openK3ManagementReportQuestions(report.k3_disclosures)
  const k3OpenCodes = new Set(k3Open.map((evaluation) => evaluation.code))
  const listed = issues.directors_report.questions.filter(
    (issue) => !isDirectorsReportTextCode(issue.code) && !k3OpenCodes.has(issue.code),
  )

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

      <FlowStepIssues issues={issues.directors_report.deviations} />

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
                  <PlusIcon className="h-3 w-3" aria-hidden="true" />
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
        <p className={FIELD_NOTE}>{t('overview.note')}</p>
      </FlowSection>

      <FlowSection title={t('equity.title')}>
        <EquityTable specification={report.equity_specification} legacy={fb.egen_kapital_changes} />
        {report.equity_specification?.placement === 'separate_statement' ? (
          <p className={FIELD_NOTE}>{t('equity.separate')}</p>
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

      {k3Texts.length > 0 || k3Open.length > 0 ? (
        <FlowSection
          title={t('k3.title')}
          right={
            <Button variant="ghost" size="toolbar" onClick={() => goTo('notes')}>
              {t('k3.change')}
            </Button>
          }
        >
          {k3Open.length > 0 ? (
            // Amber once the person tried to approve past them, as a question left reads.
            <p className={tried.has('directors_report') ? 'text-xs font-medium leading-[18px] text-attn' : FIELD_NOTE}>
              {t('k3.open', { count: k3Open.length })}
            </p>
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
        disabled={saving || description.dirty || events.dirty}
        note={
          description.failed || events.failed
            ? t('not_saved')
            : saving || description.dirty || events.dirty
              ? t('saving')
              : undefined
        }
      />
    </div>
  )
}
