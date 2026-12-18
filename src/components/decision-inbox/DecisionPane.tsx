'use client'

import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'
import { ArrowLeftIcon, ChevronDownIcon, ChevronUpIcon, XMarkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import type { DecisionPane as Pane } from '@/lib/worklist/decision-inbox'
import type { PaneContext } from './pane-context'
import { useGroupLabel } from './DecisionList'

function PaneLoading() {
  return (
    <div className="space-y-3" aria-hidden="true">
      <Skeleton className="h-8 w-56 rounded-sm" />
      <Skeleton className="h-4 w-40 rounded-sm" />
      <Skeleton className="h-28 w-full rounded-sm" />
    </div>
  )
}

// Each kind's pane loads when a row of that kind is first opened: a list of
// bank rows never loads the document stage or the proposal review.
const loading = () => <PaneLoading />
const DocumentPane = dynamic(() => import('./panes/DocumentPane'), { loading })
const MissingPane = dynamic(() => import('./panes/MissingPane'), { loading })
const BankPane = dynamic(() => import('./panes/BankPane'), { loading })
const SkattekontoPane = dynamic(() => import('./panes/SkattekontoPane'), { loading })
const SupplierInvoicePane = dynamic(() => import('./panes/SupplierInvoicePane'), { loading })
const QuestionPane = dynamic(() => import('./panes/QuestionPane'), { loading })
const ProposalPane = dynamic(() => import('./panes/ProposalPane'), { loading })
const TaskPane = dynamic(() => import('./panes/TaskPane'), { loading })

function PaneBody({ pane, ctx }: { pane: Pane; ctx: PaneContext }) {
  switch (pane.kind) {
    case 'document':
      return <DocumentPane inboxItemId={pane.inboxItemId} ctx={ctx} />
    case 'missing':
      return <MissingPane transactionId={pane.transactionId} ctx={ctx} />
    case 'bank':
      return <BankPane row={pane.row} door={pane.door} ctx={ctx} />
    case 'skattekonto':
      return <SkattekontoPane skattekontoId={pane.skattekontoId} ctx={ctx} />
    case 'supplier_invoice':
      return <SupplierInvoicePane supplierInvoiceId={pane.supplierInvoiceId} bookedVerifikat={pane.bookedVerifikat} ctx={ctx} />
    case 'question':
      return <QuestionPane questionId={pane.questionId} ctx={ctx} />
    case 'proposal':
      return <ProposalPane operationId={pane.operationId} ctx={ctx} />
    case 'task':
      return <TaskPane inboxItemId={pane.inboxItemId} documentId={pane.documentId} ctx={ctx} />
  }
}

/**
 * The open row, beside the list (on a phone in its place): a bar with the
 * row's verb, where it is in the list and the steps to the row before and
 * after, then the row's own pane. On a phone the bar leads back to the list;
 * beside it, it closes the pane. The keys (J, K, Esc) are the page's.
 */
export function DecisionPane({
  pane,
  ctx,
  position,
  beside,
  onStep,
}: {
  pane: Pane
  ctx: PaneContext
  position: { index: number; total: number } | null
  /** Beside the list (a wide page); otherwise the pane has the page to itself. */
  beside: boolean
  onStep: (step: 1 | -1) => void
}) {
  const t = useTranslations('decision_inbox')
  const groupLabel = useGroupLabel()
  const canPrevious = position !== null && position.index > 1
  const canNext = position !== null && position.index < position.total

  return (
    <div className="space-y-4">
      <div className="flex h-8 items-center gap-2">
        {beside ? (
          <span className="text-xs font-medium text-muted-foreground">{groupLabel(ctx.row.place)}</span>
        ) : (
          <Button variant="ghost" onClick={ctx.close} className="-ml-2.5">
            <ArrowLeftIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {t('title')}
          </Button>
        )}
        {position && (
          <span className="text-xs tabular-nums text-muted-foreground">{t('position', { index: position.index, total: position.total })}</span>
        )}
        <span className="flex-1" />
        <Button variant="ghost" size="icon" aria-label={t('previous')} disabled={!canPrevious} onClick={() => onStep(-1)}>
          <ChevronUpIcon className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="icon" aria-label={t('next')} disabled={!canNext} onClick={() => onStep(1)}>
          <ChevronDownIcon className="h-4 w-4" />
        </Button>
        {beside && (
          <Button variant="ghost" size="icon" aria-label={t('close')} onClick={ctx.close}>
            <XMarkIcon className="h-4 w-4" />
          </Button>
        )}
      </div>
      <PaneBody key={ctx.row.key} pane={pane} ctx={ctx} />
    </div>
  )
}
