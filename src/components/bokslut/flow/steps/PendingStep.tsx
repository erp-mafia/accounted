'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { AnnualReportFlowStepKey } from '@/lib/bokslut/arsredovisning/flow/steps'
import { useAnnualReportFlow } from '../flow-context'
import { onePageHref } from '../links'
import { FlowContinueButton, FlowFooter, FlowStepHead, FlowStepIssues, FlowStepQuestions } from '../parts'

/**
 * A step whose screen is not built yet: the same work is done on the
 * one-page årsredovisning meanwhile (?vy=klassisk). It lists what the step
 * will ask, and it approves nothing, since it shows none of the content.
 * Seen only by companies with the annual_report_flow switch while the steps
 * land.
 */
export function PendingStep({ step }: { step: AnnualReportFlowStepKey }) {
  const t = useTranslations('annualReportFlow')
  const { periodId, issues } = useAnnualReportFlow()
  return (
    <div className="space-y-6">
      <FlowStepHead step={step} />
      <p className="text-[13px] text-muted-foreground">
        {t('pending.body')}{' '}
        <Link href={onePageHref(periodId, step)} className="font-medium text-foreground hover:underline">
          {t('pending.action')}
        </Link>
      </p>
      <FlowStepIssues issues={issues[step].deviations} />
      {/* What the step's approval will confirm is done on the one page meanwhile: listed with the questions. */}
      <FlowStepQuestions step={step} issues={[...issues[step].questions, ...issues[step].confirmations]} />
      <FlowFooter step={step} primary={<FlowContinueButton />} />
    </div>
  )
}
