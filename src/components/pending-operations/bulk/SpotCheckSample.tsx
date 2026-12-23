'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { LIST_BLEED_CLASS } from '@/components/ui/dry-table'
import { pendingDailyBatchTypeOf } from '@/lib/pending-operations/daily-batches'
import { cn } from '@/lib/utils'
import type { PendingOperation } from '@/types'
import { useComplianceWarningText } from '../OperationPreview'
import { ReviewFinalChip } from '../ProposalReview'
import { RowAmount } from '../RowAmount'
import { complianceWarningOf } from '../vocabulary'
import { SPOT_CHECK_REASON_KEY, bulkActionLabel } from './bulk-model'
import type { BulkApproval } from './use-bulk-approval'

/**
 * The spot check before approving all (Rutin, Att göra V8): a few of the
 * proposals to look at, each with why it was picked (spot-check.ts) and its
 * warning or the agent's reason, over what approving all of them does. The
 * approval of all stands in the top bar above it (BulkApproveAllButton);
 * how a sampled proposal is opened or rejected is the list's own.
 */
export function SpotCheckSample({
  bulk,
  titleOf,
  metaOf,
  actionsOf,
  onBack,
}: {
  bulk: BulkApproval
  /** The proposal's name as its list names it. */
  titleOf: (op: PendingOperation) => string
  /** The line after the reason it was picked: what kind, who staged it, when. */
  metaOf: (op: PendingOperation) => string
  /** The ways to look closer at one of them (open it, reject it). */
  actionsOf: (op: PendingOperation) => ReactNode
  onBack: () => void
}) {
  const t = useTranslations('pending')
  const complianceWarningText = useComplianceWarningText()
  return (
    <section className="stagger-enter" aria-label={t('spot_title')}>
      <h2 className="text-xl text-strong">
        {t('spot_headline', { sample: bulk.spotSample.length, count: bulk.eligible.length })}
      </h2>
      <p className="mt-1 text-[13px] text-muted-foreground">
        {bulk.breakdown.map(([type, count]) => bulkActionLabel(type, count, t)).join(' ')}
      </p>
      <div className={cn(LIST_BLEED_CLASS, 'mt-4 border-t-hairline')}>
        {bulk.spotSample.map(({ op, reason }) => {
          const warning = complianceWarningOf(op)
          return (
            <div key={op.id} className="border-b-hairline px-2 py-3">
              <div className="flex min-w-0 items-baseline gap-3">
                {/* data-ph-mask: the title carries counterparty and amount. */}
                <p className="min-w-0 flex-1 break-words text-[13px] font-medium text-strong" data-ph-mask="">
                  {titleOf(op)}
                </p>
                {!pendingDailyBatchTypeOf(op) && <ReviewFinalChip op={op} />}
                <RowAmount op={op} />
              </div>
              <p className="mt-0.5 break-words text-xs text-muted-foreground">
                {t(SPOT_CHECK_REASON_KEY[reason])} · {metaOf(op)}
              </p>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                <p className="min-w-0 flex-1 basis-64 break-words text-[13px]" data-ph-mask="">
                  {warning ? complianceWarningText(warning) : (op.agent_reason ?? '')}
                </p>
                <span className="-mr-2 flex shrink-0 items-center gap-1">{actionsOf(op)}</span>
              </div>
            </div>
          )
        })}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">{t('spot_note', { sample: bulk.spotSample.length })}</p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button variant="ghost" onClick={onBack}>
          {t('spot_back')}
        </Button>
      </div>
    </section>
  )
}
