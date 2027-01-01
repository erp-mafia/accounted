'use client'

import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'
import { Skeleton } from '@/components/ui/skeleton'
import { InkorgFocus, type FocusMotion } from '@/components/inkorg/InkorgFocus'
import { stageOf, type DecisionStage } from '@/lib/worklist/decision-inbox'
import type { NextStepRow } from '@/lib/worklist/next-step-list'
import type { StageContext } from './stage-context'
import { useGroupLabel } from './DecisionList'

function StageLoading() {
  return (
    <div className="flex flex-col gap-8 lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:gap-10" aria-hidden="true">
      <Skeleton className="order-2 aspect-[210/297] w-full rounded-lg lg:order-1 lg:h-[calc(100vh-12rem)] lg:w-auto" />
      <div className="order-1 space-y-3 lg:order-2">
        <Skeleton className="h-8 w-56 rounded-sm" />
        <Skeleton className="h-4 w-40 rounded-sm" />
        <Skeleton className="h-8 w-72 rounded-sm" />
      </div>
    </div>
  )
}

// Each kind's stage loads when a row of that kind is first opened: a list of
// bank rows never loads the document stage or the proposal review.
const loading = () => <StageLoading />
const DocumentStage = dynamic(() => import('./stages/DocumentStage'), { loading })
const MissingStage = dynamic(() => import('./stages/MissingStage'), { loading })
const BankStage = dynamic(() => import('./stages/BankStage'), { loading })
const SkattekontoStage = dynamic(() => import('./stages/SkattekontoStage'), { loading })
const SupplierInvoiceStage = dynamic(() => import('./stages/SupplierInvoiceStage'), { loading })
const AttestStage = dynamic(() => import('./stages/AttestStage'), { loading })
const QuestionStage = dynamic(() => import('./stages/QuestionStage'), { loading })
const ProposalStage = dynamic(() => import('./stages/ProposalStage'), { loading })
const TaskStage = dynamic(() => import('./stages/TaskStage'), { loading })

function Stage({ pane, ctx }: { pane: DecisionStage; ctx: StageContext }) {
  switch (pane.kind) {
    case 'document':
      return <DocumentStage inboxItemId={pane.inboxItemId} ctx={ctx} />
    case 'missing':
      return <MissingStage transactionId={pane.transactionId} ctx={ctx} />
    case 'bank':
      return <BankStage row={pane.row} door={pane.door} ctx={ctx} />
    case 'skattekonto':
      return <SkattekontoStage skattekontoId={pane.skattekontoId} ctx={ctx} />
    case 'supplier_invoice':
      return <SupplierInvoiceStage supplierInvoiceId={pane.supplierInvoiceId} bookedVerifikat={pane.bookedVerifikat} ctx={ctx} />
    case 'attest':
      return <AttestStage supplierInvoiceId={pane.supplierInvoiceId} ctx={ctx} />
    case 'question':
      return <QuestionStage questionId={pane.questionId} ctx={ctx} />
    case 'proposal':
      return <ProposalStage operationId={pane.operationId} ctx={ctx} />
    case 'task':
      return <TaskStage inboxItemId={pane.inboxItemId} documentId={pane.documentId} ctx={ctx} />
  }
}

/**
 * One row in focus, in place of the list, as Inkommande opens an item
 * (InkorgFocus): back to the row's group, where it is in that group ("3 av
 * 20"), the steps to the row before and after in it, then the row's stage on
 * the desk. The page's heading already says Inkorg, and its help the keys
 * (J, K, Esc), which are the page's.
 */
export default function DecisionFocus({
  keys,
  openKey,
  motion,
  rowOf,
  contextOf,
  onStep,
  onBack,
}: {
  keys: readonly string[]
  openKey: string
  motion: FocusMotion
  rowOf: (key: string) => NextStepRow | null
  contextOf: (row: NextStepRow) => StageContext
  onStep: (step: 1 | -1) => void
  onBack: () => void
}) {
  const t = useTranslations('decision_inbox')
  const groupLabel = useGroupLabel()
  const open = rowOf(openKey)
  return (
    <InkorgFocus
      ids={keys}
      focusId={openKey}
      motionState={motion}
      viewLabel={open ? groupLabel(open.place) : t('title')}
      keysHint={false}
      onStep={onStep}
      onBack={onBack}
      renderStage={(key) => {
        const row = rowOf(key)
        const pane = row ? stageOf(row) : null
        return row && pane ? <Stage key={key} pane={pane} ctx={contextOf(row)} /> : null
      }}
    />
  )
}
