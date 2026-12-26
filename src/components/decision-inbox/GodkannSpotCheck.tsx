'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { BulkApproveAllButton } from '@/components/pending-operations/bulk/BulkApproveButton'
import { SpotCheckSample } from '@/components/pending-operations/bulk/SpotCheckSample'
import type { BulkApproval } from '@/components/pending-operations/bulk/use-bulk-approval'
import { originLabel } from '@/components/pending-operations/origin-label'
import { useProposalTitle } from '@/components/pending-operations/proposal-title'
import { operationLabel } from '@/components/pending-operations/vocabulary'
import { useAttribution } from '@/lib/attribution/use-attribution'
import { DECISION_INBOX_PATH, DECISION_INBOX_PLACE_PARAM, proposalRowKey } from '@/lib/worklist/decision-inbox-address'
import type { PendingOperation } from '@/types'
import { useGroupLabel } from './DecisionList'

/**
 * Godkänn's spot check before approving all, as Att godkänna has it
 * (SpotCheckSample): a few of the proposals to look at, with the approval of
 * all in the top bar above them. A sampled proposal opens in focus, where it
 * is approved or rejected on its own; back returns to Godkänn's list.
 */
export function GodkannSpotCheck({
  bulk,
  canWrite,
  onOpen,
  onBack,
}: {
  bulk: BulkApproval
  canWrite: boolean
  /** Opens a row in focus, by its key. */
  onOpen: (key: string) => void
  onBack: () => void
}) {
  const t = useTranslations('pending')
  const tCommon = useTranslations('common')
  const titleOf = useProposalTitle()
  const groupLabel = useGroupLabel()
  const { format: attribute } = useAttribution()
  // What kind, and who staged it when it was not the person: the line the focus view's head shows.
  const metaOf = (op: PendingOperation) =>
    [
      operationLabel(op.operation_type, t, op.params),
      op.actor_type && op.actor_type !== 'user' ? (originLabel(op, t, attribute) ?? op.actor_label ?? null) : null,
    ]
      .filter(Boolean)
      .join(' · ')
  return (
    <>
      <PageHeader
        title={t('spot_title')}
        parent={{
          label: groupLabel('godkann'),
          href: `${DECISION_INBOX_PATH}?${DECISION_INBOX_PLACE_PARAM}=godkann`,
          onClick: (event) => {
            event.preventDefault()
            onBack()
          },
        }}
        action={
          <BulkApproveAllButton
            bulk={bulk}
            idle={t('approve_all_count', { count: bulk.eligible.length })}
            onPress={() => bulk.press('top')}
            canWrite={canWrite}
            rejecting={bulk.rejecting}
          />
        }
      />
      <SpotCheckSample
        bulk={bulk}
        titleOf={titleOf}
        metaOf={metaOf}
        actionsOf={(op) => (
          <Button variant="ghost" onClick={() => onOpen(proposalRowKey(op.id))}>
            {tCommon('open')}
          </Button>
        )}
        onBack={onBack}
      />
    </>
  )
}
