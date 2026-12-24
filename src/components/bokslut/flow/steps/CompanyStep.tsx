'use client'

import Link from 'next/link'
import * as React from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type {
  AnnualReportComplianceIssue,
  AnnualReportIssueWayOut,
  AnnualReportProfile,
} from '@/lib/bokslut/arsredovisning/compliance-types'
import {
  companyFactsAnswer,
  companyQuestionCodes,
  companyQuestionOpen,
  firstYearAnswersSize,
  sieImportSettlesSize,
  companyQuestions,
  noFactApplies,
  type CompanyFactKey,
  type CompanyQuestionKey,
} from '@/lib/bokslut/arsredovisning/flow/company-questions'
import { isOutsideSupportCode } from '@/lib/bokslut/arsredovisning/flow/issues'
import { k3TransitionHref } from '@/lib/bokslut/k3-transition/transition'
import { AUDITOR_OPINIONS } from '@/lib/bokslut/arsredovisning/workflow-schemas'
import { parseDecimalInput } from '@/lib/money'
import { cn, intlDateLocale } from '@/lib/utils'
import { useAnnualReportFlow } from '../flow-context'
import { FlowSaveNote, FlowUnitInput, useFieldDraft } from '../fields'
import { SIE_EXPORT_HREF, SIE_IMPORT_HREF } from '../links'
import { FlowFooter, FlowSection, FlowStepHead, FlowStepQuestions } from '../parts'
import { AnswerChoice, FlowQuestion, YesNo } from '../questions'
import { useFlowSave } from '../use-flow-save'

const COMPANY_SETTINGS = '/settings/company'
const FISCAL_YEAR_SETTINGS = '/settings/fiscal-years'
const BOOKKEEPING_SETTINGS = '/settings/bookkeeping'
const ASSET_REGISTER = '/assets'

/** An ISO date written out ("1 januari 2026"), read as the calendar date it names. */
function longDate(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(intlDateLocale(locale), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00Z`))
}

const PERCENT_FIELD = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2, useGrouping: false })

/** A share in percent typed into the field: empty is none, anything outside 0 to 100 is not an answer. */
function parsePercentField(text: string): number | null | undefined {
  if (text.trim() === '') return null
  const value = parseDecimalInput(text)
  return value !== null && value >= 0 && value <= 100 ? value : undefined
}

type SettingsAction = { label: string; href: string }

/** One fact the report states: what it is, its value, and where it is changed. */
function DocumentFact({ label, children, source }: { label: string; children: React.ReactNode; source?: React.ReactNode }) {
  return (
    <div className="grid min-h-[42px] grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto] items-center gap-4 border-b-hairline py-2 text-[13px]">
      <dt className="text-foreground/80">{label}</dt>
      <dd className="min-w-0 font-medium text-strong" data-ph-mask="">
        {children}
      </dd>
      <dd className="text-right text-xs">{source}</dd>
    </div>
  )
}

function SourceLink({ href, children, action }: { href: string; children: React.ReactNode; action?: boolean }) {
  return (
    <Link
      href={href}
      className={cn(
        'whitespace-nowrap transition-colors duration-150',
        action ? 'font-medium text-foreground hover:underline' : 'text-muted-foreground hover:text-foreground',
      )}
    >
      {children}
    </Link>
  )
}

/** The step's findings, each with what to do and, when it is a setting, where. */
function CompanyDeviations({
  issues,
  actionFor,
}: {
  issues: readonly AnnualReportComplianceIssue[]
  actionFor: (issue: AnnualReportComplianceIssue) => SettingsAction | undefined
}) {
  if (issues.length === 0) return null
  return (
    <div className="space-y-2">
      {issues.map((issue, i) => (
        <AttnLine key={`${issue.code}-${i}`} action={actionFor(issue)}>
          {issue.remediation ? `${issue.message} ${issue.remediation}` : issue.message}
        </AttnLine>
      ))}
    </div>
  )
}

/**
 * Steg 1, Företaget: what the report states about the company and the year,
 * each fact with the setting it comes from, then the answers the rules for
 * the year need (eligibility.ts): revision, the facts that rule out K2 or
 * the document, and for K3 its own two. Answers save as they are given,
 * through the route the one-page årsredovisning saves them with; approving
 * the step records the K2 assessment (FlowFooter, approvalConfirmations).
 */
export function CompanyStep() {
  const t = useTranslations('annualReportFlow.company')
  const tStudio = useTranslations('annualReportStudio')
  const locale = useLocale()
  const { report, compliance, issues, tried, canWrite, lockedTitle, periodId } = useAnnualReportFlow()
  const { saving, inFlight, saveCompliance } = useFlowSave({ failedTitle: t('save_failed') })
  const [factsOpened, setFactsOpened] = React.useState(false)

  // The stored answers, with what was just sent shown at once.
  const profile: AnnualReportProfile = { ...compliance.profile, ...inFlight.compliance }
  const questions = companyQuestions({
    framework: report.accounting_framework === 'k3' ? 'k3' : 'k2',
    periodStart: report.fiscal_period.period_start,
    periodEnd: report.fiscal_period.period_end,
    k2ReliefRule: compliance.eligibility.k2_relief_rule,
  })
  const answeredHere = companyQuestionCodes(questions)
  const stepQuestions = issues.company.questions
  const triedHere = tried.has('company')
  // Marked once the person tried to approve with this answer still missing.
  const missing = (key: CompanyQuestionKey, value: unknown) =>
    triedHere && value === null && companyQuestionOpen(stepQuestions, key)

  const firm = useFieldDraft<string>({
    value: profile.auditor_firm_name,
    parse: (text) => (text.trim() === '' ? null : text),
    format: (value) => value,
    onCommit: (value) => saveCompliance({ auditor_firm_name: value }),
  })
  const buildingShare = useFieldDraft<number>({
    value: profile.building_revenue_share_pct,
    parse: parsePercentField,
    format: (value) => PERCENT_FIELD.format(value),
    onCommit: (value) => saveCompliance({ building_revenue_share_pct: value }),
  })
  // A refused save stays in its field as typed: what the page shows is not stored.
  // Only a field on the page holds the step: one hidden by an answer cannot be left to try again.
  const unsaved =
    (profile.auditor_report_required === true && firm.failed) || (questions.buildingRevenueShare && buildingShare.failed)

  const factsAnswer = companyFactsAnswer(profile, questions.facts)
  // "Ja, något" opens the facts one by one; an answer of yes keeps them open.
  const factsOpen = factsOpened || factsAnswer === 'some'
  const factsChoice = factsOpen ? 'some' : factsAnswer === 'none' ? 'none' : null
  const lockTitle = canWrite ? undefined : lockedTitle
  const company = report.company
  const office = company.registered_office?.trim() ?? ''
  // K3: the previous year's framework as Accounted records it (k3-first-year.ts, k3PreviousYear). A
  // record it relies on decides the first K3 year, so it is shown, not asked; "no earlier
  // report" is offered only while Accounted holds no earlier year, and an earlier answer of it
  // reads as unanswered then, since the check reads it as unknown (k3FirstYearStatus).
  const previousYear = report.k3_previous_year
  const recordedPrevious = previousYear?.recorded_framework ?? null
  const noneContradicted = previousYear?.held === true && profile.previous_year_framework === 'none'
  const previousAnswer = noneContradicted ? null : profile.previous_year_framework
  // While Accounted holds no earlier year the first-year question answers the year's size too
  // (company-questions.ts). An answer other than "Ingen, första året" leaves it open, so the
  // question then says what does settle it.
  const sizeOpen = firstYearAnswersSize(stepQuestions)
  // A group size of 'none' is no size for a moderföretag (eligibility.ts): none is chosen, and
  // the question is open.
  const groupSize =
    profile.parent_group_size === 'small' || profile.parent_group_size === 'large' ? profile.parent_group_size : null

  // The first step of a remediation that starts outside the årsredovisning:
  // the year-end computes and posts the deferred tax, and in a year that
  // cannot take it now, the lock date is moved or the year unlocked or
  // opened again first, as the finding says.
  const wayOutAction = (wayOut: AnnualReportIssueWayOut): SettingsAction => {
    switch (wayOut) {
      case 'lock_date':
        return { label: t('action_lock_date'), href: BOOKKEEPING_SETTINGS }
      case 'unlock_year':
        return { label: t('action_unlock_year'), href: FISCAL_YEAR_SETTINGS }
      case 'reopen_year':
        return { label: t('action_reopen_year'), href: FISCAL_YEAR_SETTINGS }
      case 'bokslut':
        return { label: t('action_bokslut'), href: `/bookkeeping/year-end?period=${encodeURIComponent(periodId)}` }
    }
  }

  const deviationAction = ({ code, way_out }: AnnualReportComplianceIssue): SettingsAction | undefined => {
    if (way_out) return wayOutAction(way_out)
    if (code === 'AR-COMPANY-NAME' || code === 'AR-COMPANY-ORGNR') return { label: t('action_company'), href: COMPANY_SETTINGS }
    // A year outside what Accounted's K3 document covers is prepared by a redovisningskonsult
    // or revisor, as the finding says: from the SIE file.
    if (isOutsideSupportCode(code)) return { label: t('action_sie'), href: SIE_EXPORT_HREF }
    // The size of a year whose previous year Accounted holds without verifikat: importing that
    // year's SIE4 with them settles it (company-questions.ts). Unreadable figures have no action.
    if (code === 'AR-K3-SIZE-UNKNOWN' && sieImportSettlesSize(previousYear)) {
      return { label: t('action_sie_import'), href: SIE_IMPORT_HREF }
    }
    // The first K3 year after K2 waits for its transition to K3, made in the year's bokslut
    // (Kontroll, the transition card).
    if (code === 'AR-K3-TRANSITION-MISSING') {
      return { label: t('action_k3_transition'), href: k3TransitionHref(report.fiscal_period.id) }
    }
    if (code.startsWith('AR-FISCAL-PERIOD-')) return { label: t('action_fiscal_year'), href: FISCAL_YEAR_SETTINGS }
    // It rests on the figures of an earlier year, given there, as the finding says.
    if (code === 'AR-K2-SIZE-UNKNOWN') return undefined
    // Every other K2 finding on this step is a reason the company may not use K2.
    if (code.startsWith('AR-K2-')) return { label: t('action_framework'), href: BOOKKEEPING_SETTINGS }
    // The register holds the tax plans.
    if (code === 'AR-K3-TAX-PLAN-MISSING' || code === 'AR-K3-TAX-PLAN-LATER-YEAR') return { label: t('action_assets'), href: ASSET_REGISTER }
    return undefined
  }

  const factQuestion = (key: CompanyFactKey) => (
    <FlowQuestion
      className="pl-4"
      question={t(`facts.${key}`)}
      unanswered={missing(key, profile[key])}
      answer={
        <YesNo
          value={profile[key]}
          onChange={(value) => void saveCompliance({ [key]: value } as Partial<Record<CompanyFactKey, boolean>>)}
          label={t(`facts.${key}`)}
          disabled={!canWrite}
          title={lockTitle}
        />
      }
    />
  )

  return (
    <div className="space-y-6">
      <FlowStepHead step="company" />
      <CompanyDeviations issues={issues.company.deviations} actionFor={deviationAction} />

      <FlowSection title={t('doc_title')}>
        <dl>
          <DocumentFact label={t('name')} source={<SourceLink href={COMPANY_SETTINGS}>{t('source_company')}</SourceLink>}>
            {company.name}
          </DocumentFact>
          <DocumentFact label={t('org_number')} source={<SourceLink href={COMPANY_SETTINGS}>{t('source_company')}</SourceLink>}>
            {company.org_number}
          </DocumentFact>
          <DocumentFact
            label={t('registered_office')}
            source={
              <SourceLink href={COMPANY_SETTINGS} action={!office}>
                {office ? t('source_company') : t('add_registered_office')}
              </SourceLink>
            }
          >
            {office || (
              <span className={cn('font-normal', missing('registered_office', null) ? 'text-attn' : 'text-muted-foreground')}>
                {t('registered_office_missing')}
              </span>
            )}
          </DocumentFact>
          <DocumentFact
            label={t('fiscal_year')}
            source={<SourceLink href={FISCAL_YEAR_SETTINGS}>{t('source_fiscal_years')}</SourceLink>}
          >
            {t('fiscal_year_value', {
              start: longDate(report.fiscal_period.period_start, locale),
              end: longDate(report.fiscal_period.period_end, locale),
            })}
          </DocumentFact>
          <DocumentFact
            label={t('comparative_year')}
            source={<SourceLink href={FISCAL_YEAR_SETTINGS}>{t('source_fiscal_years')}</SourceLink>}
          >
            {report.previous_period?.name ?? <span className="font-normal text-muted-foreground">{t('comparative_none')}</span>}
          </DocumentFact>
          <DocumentFact
            label={t('framework')}
            source={<SourceLink href={BOOKKEEPING_SETTINGS}>{t('source_bookkeeping')}</SourceLink>}
          >
            {report.accounting_framework === 'k3' ? t('framework_k3') : t('framework_k2')}
          </DocumentFact>
          <DocumentFact label={t('currency')}>
            {profile.reporting_currency === 'EUR' ? t('currency_eur') : t('currency_sek')}
          </DocumentFact>
        </dl>
      </FlowSection>

      <FlowSection title={t('audit_title')}>
        <div>
          <FlowQuestion
            question={t('audit_question')}
            help={t('audit_help')}
            answer={
              <YesNo
                value={profile.auditor_report_required}
                onChange={(value) => void saveCompliance({ auditor_report_required: value })}
                label={t('audit_question')}
                disabled={!canWrite}
                title={lockTitle}
              />
            }
          >
            {profile.auditor_report_required ? (
              <div className="grid animate-fade-in gap-4 sm:grid-cols-2">
                <div className="grid content-start gap-1.5">
                  <Label htmlFor="ar-flow-auditor-firm" className="text-xs font-medium text-muted-foreground">
                    {t('auditor_firm')}
                  </Label>
                  <Input
                    id="ar-flow-auditor-firm"
                    {...firm.field}
                    maxLength={200}
                    placeholder={tStudio('auditor_firm_name_placeholder')}
                    disabled={!canWrite}
                    title={lockTitle}
                  />
                  <p className="text-xs text-muted-foreground">{t('auditor_firm_help')}</p>
                </div>
                <div className="grid content-start gap-1.5">
                  <Label htmlFor="ar-flow-auditor-opinion" className="text-xs font-medium text-muted-foreground">
                    {t('auditor_opinion')}
                  </Label>
                  <Select
                    value={profile.auditor_opinion ?? ''}
                    onValueChange={(next) =>
                      void saveCompliance({ auditor_opinion: (next || null) as AnnualReportProfile['auditor_opinion'] })
                    }
                    disabled={!canWrite}
                  >
                    <SelectTrigger id="ar-flow-auditor-opinion" title={lockTitle}>
                      <SelectValue placeholder={tStudio('auditor_opinion_unanswered')} />
                    </SelectTrigger>
                    <SelectContent>
                      {AUDITOR_OPINIONS.map((opinion) => (
                        <SelectItem key={opinion} value={opinion}>
                          {tStudio(`auditor_opinion_options.${opinion}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">{t('auditor_opinion_help')}</p>
                </div>
              </div>
            ) : null}
          </FlowQuestion>
        </div>
      </FlowSection>

      <FlowSection title={t('scope_title')}>
        <div>
          <FlowQuestion
            question={
              factsOpen ? (
                <span className="font-normal text-foreground/80">{t('scope_each')}</span>
              ) : (
                <ul className="grid gap-1 font-normal text-foreground/80">
                  {questions.facts.map((key) => (
                    <li
                      key={key}
                      className="flex items-baseline gap-2.5 before:size-1 before:shrink-0 before:-translate-y-0.5 before:rounded-full before:bg-line-strong before:content-['']"
                    >
                      {t(`facts.${key}`)}
                    </li>
                  ))}
                </ul>
              )
            }
            unanswered={!factsOpen && questions.facts.some((key) => missing(key, profile[key]))}
            answer={
              <AnswerChoice
                value={factsChoice}
                options={[
                  { value: 'none', label: t('scope_none') },
                  { value: 'some', label: t('scope_some') },
                ]}
                onChange={(choice) => {
                  if (choice === 'some') {
                    setFactsOpened(true)
                    return
                  }
                  setFactsOpened(false)
                  void saveCompliance(noFactApplies(questions.facts))
                }}
                label={t('scope_title')}
                disabled={!canWrite}
                title={lockTitle}
              />
            }
          />
          {factsOpen ? (
            <div className="animate-fade-in">
              {questions.facts.map((key) => (
                <React.Fragment key={key}>
                  {factQuestion(key)}
                  {key === 'is_parent_company' && profile.is_parent_company ? (
                    <>
                      <FlowQuestion
                        className="pl-8"
                        question={t('group_size')}
                        unanswered={missing('parent_group_size', groupSize)}
                        answer={
                          <AnswerChoice
                            value={groupSize}
                            options={[
                              { value: 'small', label: t('group_small') },
                              { value: 'large', label: t('group_large') },
                            ]}
                            onChange={(size) => void saveCompliance({ parent_group_size: size })}
                            label={t('group_size')}
                            disabled={!canWrite}
                            title={lockTitle}
                          />
                        }
                      />
                      <FlowQuestion
                        className="pl-8"
                        question={t('consolidated')}
                        unanswered={missing('prepares_consolidated_accounts', profile.prepares_consolidated_accounts)}
                        answer={
                          <YesNo
                            value={profile.prepares_consolidated_accounts}
                            onChange={(value) => void saveCompliance({ prepares_consolidated_accounts: value })}
                            label={t('consolidated')}
                            disabled={!canWrite}
                            title={lockTitle}
                          />
                        }
                      />
                    </>
                  ) : null}
                </React.Fragment>
              ))}
            </div>
          ) : null}
          {questions.buildingRevenueShare ? (
            <FlowQuestion
              question={t('building_share')}
              help={
                buildingShare.invalid ? (
                  <span className="text-attn">{t('building_share_invalid')}</span>
                ) : (
                  t('building_share_help')
                )
              }
              unanswered={missing('building_revenue_share_pct', profile.building_revenue_share_pct)}
              answer={
                <FlowUnitInput
                  unit="%"
                  className="w-[96px]"
                  {...buildingShare.field}
                  aria-label={t('building_share')}
                  disabled={!canWrite}
                  title={lockTitle}
                />
              }
            />
          ) : null}
        </div>
      </FlowSection>

      {questions.k3 ? (
        <FlowSection title={t('k3_title')}>
          <div>
            {recordedPrevious ? (
              <FlowQuestion
                question={t('previous_framework')}
                help={t('previous_framework_recorded')}
                answer={
                  <>
                    <span className="text-[13px] font-medium text-strong">
                      {recordedPrevious === 'k3' ? t('previous_k3') : t('previous_k2')}
                    </span>
                    <SourceLink href={BOOKKEEPING_SETTINGS}>{t('source_bookkeeping')}</SourceLink>
                  </>
                }
              />
            ) : (
              <FlowQuestion
                question={t('previous_framework')}
                help={
                  noneContradicted ? (
                    t('previous_none_held')
                  ) : sizeOpen ? (
                    <span className={previousAnswer === null ? undefined : 'text-attn'}>{t('previous_size_open')}</span>
                  ) : undefined
                }
                unanswered={missing('previous_year_framework', previousAnswer)}
                answer={
                  <AnswerChoice
                    value={previousAnswer}
                    options={[
                      { value: 'k3', label: t('previous_k3') },
                      { value: 'k2', label: t('previous_k2') },
                      ...(previousYear?.held ? [] : [{ value: 'none' as const, label: t('previous_none') }]),
                    ]}
                    onChange={(framework) => void saveCompliance({ previous_year_framework: framework })}
                    label={t('previous_framework')}
                    disabled={!canWrite}
                    title={lockTitle}
                  />
                }
              />
            )}
            <FlowQuestion
              question={t('temporary_differences')}
              help={t('temporary_differences_help')}
              unanswered={missing('has_other_temporary_differences', profile.has_other_temporary_differences)}
              answer={
                <YesNo
                  value={profile.has_other_temporary_differences}
                  onChange={(value) => void saveCompliance({ has_other_temporary_differences: value })}
                  label={t('temporary_differences')}
                  disabled={!canWrite}
                  title={lockTitle}
                />
              }
            />
          </div>
        </FlowSection>
      ) : null}

      <FlowStepQuestions step="company" issues={stepQuestions.filter((issue) => !answeredHere.has(issue.code))} />

      <FlowFooter
        step="company"
        note={canWrite ? <FlowSaveNote saving={saving} failed={unsaved} label={t('saves_itself')} /> : undefined}
        disabled={saving || buildingShare.invalid || unsaved}
      />
    </div>
  )
}
