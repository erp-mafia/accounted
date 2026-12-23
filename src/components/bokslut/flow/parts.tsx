'use client'

import * as React from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { ArrowRightIcon, CheckIcon, EyeIcon } from '@/components/icons'
import { ATTN_ACTION_CLASS, AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { StepBar } from '@/components/ui/step-bar'
import { ANNUAL_REPORT_FLOW_STEP_KEYS, isApprovableStepKey, type AnnualReportFlowStepKey } from '@/lib/bokslut/arsredovisning/flow/steps'
import { flowStepAnswering } from '@/lib/bokslut/arsredovisning/flow/issues'
import type { AnnualReportComplianceIssue } from '@/lib/bokslut/arsredovisning/compliance-types'
import { cn } from '@/lib/utils'
import { useAnnualReportFlow } from './flow-context'
import { onePageHref } from './links'
import { FlowQuestion } from './questions'

/**
 * The top of a step: "Steg 3 av 9", its name, one sentence on what to do,
 * and a quiet "Godkänd" once approved as it reads now. While a version is
 * out for signature or filed, the content steps say so here.
 */
export function FlowStepHead({ step, lead }: { step: AnnualReportFlowStepKey; lead?: React.ReactNode }) {
  const t = useTranslations('annualReportFlow')
  const { states, lockingVersion } = useAnnualReportFlow()
  const index = ANNUAL_REPORT_FLOW_STEP_KEYS.indexOf(step)
  const state = states[index]
  const contentStep = index < 7
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs font-medium text-muted-foreground">{t('step_of', { n: index + 1, total: 9 })}</p>
          <h2 className="mt-0.5 text-xl font-medium leading-7 text-strong">{t(`steps.${step}`)}</h2>
          {lead ? <p className="mt-1 max-w-[600px] text-[13px] leading-5 text-pretty text-muted-foreground">{lead}</p> : null}
        </div>
        {contentStep && state?.status === 'approved' ? (
          <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 text-xs font-medium text-success">
            <CheckIcon className="h-3 w-3" aria-hidden="true" />
            {t('approved_badge')}
          </span>
        ) : contentStep && state?.status === 'changed' ? (
          <span className="mt-0.5 shrink-0 text-xs font-medium text-attn">{t('changed_badge')}</span>
        ) : null}
      </div>
      {contentStep && lockingVersion ? (
        <AttnLine tone="info">{t(`locked.${lockingVersion.status}`, { n: lockingVersion.version_number })}</AttnLine>
      ) : null}
    </div>
  )
}

/**
 * Questions on a step that the step has no answer for itself, each with a
 * way to where it is answered: the step of the nine that answers it (a K3
 * question in the step that prints it, flowStepAnswering), else the one-page
 * årsredovisning.
 * Nothing routed to a step is left unseen, and no "Svara" leads to the step
 * it stands in. Quiet until the person tried to approve past a required
 * one; then that one reads "Svar saknas".
 */
export function FlowStepQuestions({
  step,
  issues,
  className,
}: {
  step: AnnualReportFlowStepKey
  issues: readonly AnnualReportComplianceIssue[]
  className?: string
}) {
  const t = useTranslations('annualReportFlow')
  const { periodId, tried, goTo } = useAnnualReportFlow()
  if (issues.length === 0) return null
  const href = onePageHref(periodId, step)
  return (
    <FlowSection title={t('questions.title', { count: issues.length })} className={className}>
      <div>
        {issues.map((issue, i) => {
          const answering = flowStepAnswering(issue)
          return (
            <FlowQuestion
              key={`${issue.code}-${i}`}
              question={issue.message}
              help={issue.remediation}
              unanswered={tried.has(step) && issue.severity === 'error'}
              answer={
                answering === step ? null : answering ? (
                  <Button variant="outline" size="toolbar" onClick={() => goTo(answering)}>
                    {t('questions.answer')}
                  </Button>
                ) : (
                  <Button asChild variant="outline" size="toolbar">
                    <Link href={href}>{t('questions.answer')}</Link>
                  </Button>
                )
              }
            />
          )
        })}
      </div>
    </FlowSection>
  )
}

/**
 * A step's findings (amber): each deviation with what to do about it, as
 * the one-page årsredovisning shows them, and the step's control for it
 * when the step has one (`actionFor`).
 */
export function FlowStepIssues({
  issues,
  actionFor,
  className,
}: {
  issues: readonly AnnualReportComplianceIssue[]
  actionFor?: (issue: AnnualReportComplianceIssue) => React.ComponentProps<typeof AttnLine>['action']
  className?: string
}) {
  if (issues.length === 0) return null
  return (
    <div className={cn('space-y-2', className)}>
      {issues.map((issue, i) => (
        <AttnLine key={`${issue.code}-${i}`} action={actionFor?.(issue)}>
          {issue.remediation ? `${issue.message} ${issue.remediation}` : issue.message}
        </AttnLine>
      ))}
    </div>
  )
}

export interface FlowFigure {
  label: string
  amount: React.ReactNode
  note?: React.ReactNode
  tone?: 'success'
}

/** Three key figures in a row between hairlines, the amounts in the display face. */
export function FlowFigures({ figures }: { figures: readonly FlowFigure[] }) {
  return (
    <div
      className="grid border-t-hairline border-b-hairline"
      style={{ gridTemplateColumns: `repeat(${Math.max(figures.length, 1)}, minmax(0, 1fr))` }}
    >
      {figures.map((figure, i) => (
        <div key={figure.label} className={cn('min-w-0 py-3.5', i > 0 && 'border-l-hairline pl-4 sm:pl-6')}>
          <p className="text-xs text-muted-foreground">{figure.label}</p>
          <p className="mt-1 font-display text-2xl leading-8 tabular-nums text-strong" data-ph-mask="">
            {figure.amount}
          </p>
          {figure.note ? (
            <p className={cn('mt-px text-xs', figure.tone === 'success' ? 'text-success' : 'text-muted-foreground')}>
              {figure.note}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  )
}

/** A section within a step: a heading on a hairline, then its body. */
export function FlowSection({
  title,
  right,
  children,
  className,
}: {
  title: React.ReactNode
  right?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <section className={cn('space-y-3', className)}>
      <div className="flex items-center gap-2 border-b-hairline pb-2">
        <h3 className="text-[15px] font-medium leading-[22px] text-strong">{title}</h3>
        {right ? <div className="ml-auto flex items-center gap-2">{right}</div> : null}
      </div>
      {children}
    </section>
  )
}

/** A quiet confirmation line: something checked and fine. */
export function FlowOkLine({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <CheckIcon className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
      <span>{children}</span>
    </div>
  )
}

/** "Fortsätt" to the next step, for a screen with nothing to approve. */
export function FlowContinueButton() {
  const t = useTranslations('annualReportFlow')
  const { nextStep, goTo } = useAnnualReportFlow()
  if (!nextStep) return null
  return (
    <Button size="toolbar" onClick={() => goTo(nextStep)}>
      {t('footer.continue')}
      <ArrowRightIcon className="h-4 w-4" aria-hidden="true" />
    </Button>
  )
}

/**
 * The bar under every content step: Förhandsgranska, then "Godkänn och
 * fortsätt" (or Fortsätt once approved or frozen in a version). A step with
 * its own primary passes it as `primary`. After an approval refused for a
 * required question left, the note says so in amber. While the newest read
 * of the report failed, Godkänn waits and the note offers the read again:
 * the page may show an older report than the one stored. While the year is
 * outside what Accounted supports (FlowStepState.blocked), Godkänn waits
 * and the note says why from the start: no answer here settles it.
 */
export function FlowFooter({
  step,
  note,
  primary,
  disabled,
}: {
  step: AnnualReportFlowStepKey
  note?: React.ReactNode
  /** Replaces the approve button (Underskrifter and Lämna in). */
  primary?: React.ReactNode
  /** The approve button waits (a save in flight, the tax still loading). */
  disabled?: boolean
}) {
  const t = useTranslations('annualReportFlow')
  const tCommon = useTranslations('common')
  const { states, tried, goTo, nextStep, approveAndContinue, openPreview, canWrite, lockedTitle, readFailed, approveFailure, reload } =
    useAnnualReportFlow()
  const [busy, setBusy] = React.useState(false)
  const [reading, setReading] = React.useState(false)
  const index = ANNUAL_REPORT_FLOW_STEP_KEYS.indexOf(step)
  const state = states[index]
  const settled = state?.status === 'approved' || state?.status === 'done'
  const approvable = isApprovableStepKey(step)
  const refused = !settled && canWrite && tried.has(step) && (state?.required ?? 0) > 0
  const blocked = approvable && !settled && canWrite && (state?.blocked ?? 0) > 0
  // Godkänn would approve what the page shows, which may not be what is stored.
  const held = !primary && approvable && !settled && canWrite && readFailed

  const readAgain = async () => {
    setReading(true)
    try {
      await reload()
    } finally {
      setReading(false)
    }
  }

  const onApprove = async () => {
    if (!isApprovableStepKey(step)) return
    if (settled || !canWrite) {
      if (nextStep) goTo(nextStep)
      return
    }
    setBusy(true)
    try {
      await approveAndContinue(step)
    } finally {
      setBusy(false)
    }
  }

  return (
    <StepBar
      note={
        held ? (
          <span className="font-medium text-attn">
            {t('footer.read_failed')}{' '}
            <button type="button" onClick={() => void readAgain()} disabled={reading} className={ATTN_ACTION_CLASS}>
              {tCommon('retry')}
            </button>
          </span>
        ) : approveFailure?.step === step && !settled ? (
          <span role="alert" className="text-destructive">{approveFailure.text}</span>
        ) : blocked ? (
          <span className="font-medium text-attn">{t('footer.outside_support')}</span>
        ) : refused ? (
          <span className="font-medium text-attn">{t('footer.answer_first', { count: state?.required ?? 0 })}</span>
        ) : (
          note
        )
      }
    >
      <Button variant="outline" size="toolbar" onClick={openPreview}>
        <EyeIcon className="h-4 w-4" aria-hidden="true" />
        {t('footer.preview')}
      </Button>
      {primary ??
        (approvable ? (
          <Button
            size="toolbar"
            onClick={() => void onApprove()}
            disabled={busy || disabled || held || blocked}
            title={!settled && !canWrite ? lockedTitle : undefined}
          >
            {settled || !canWrite ? t('footer.continue') : t('footer.approve')}
            <ArrowRightIcon className="h-4 w-4" aria-hidden="true" />
          </Button>
        ) : null)}
    </StepBar>
  )
}
