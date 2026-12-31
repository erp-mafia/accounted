'use client'

import type { ReactNode } from 'react'
import { DocumentSheet, STAGE_ACTION_WIDTH, StageActions } from '@/components/decision-inbox/stage-parts'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { RowFailure } from '@/components/ui/row-failure'
import type { SupplierInvoiceDecisionFacts } from '@/lib/supplier-invoices/decision-facts'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { AttestAnswers, AttestPane } from './AttestPane'
import { useAttestView, type AttestOutcome } from './use-attest-view'

/** The attest view on the page itself (the Inkorg's stage, Hem's step): the picture when there is one, the facts, the answers under them. */
export function AttestInPlace({
  invoice,
  known,
  head,
  links,
  onDecided,
  onChanged,
}: {
  invoice: SupplierInvoiceAttestDue
  /** The facts, where the page has read them already. */
  known?: SupplierInvoiceDecisionFacts | null
  /** False where the page heads the invoice itself. */
  head?: boolean
  /** More quiet ways to change course, after the view's own. */
  links?: ReactNode
  onDecided: (outcome: AttestOutcome) => void | Promise<void>
  onChanged?: () => void
}) {
  const view = useAttestView(invoice, { known, onDecided, onChanged })
  const documentId = view.facts?.document_id ?? null
  return (
    <FocusDesk sheet={documentId ? <DocumentSheet documentId={documentId} /> : null}>
      <AttestPane invoice={invoice} view={view} head={head} links={links}>
        <StageActions>
          <AttestAnswers view={view} className={STAGE_ACTION_WIDTH} mainFirst />
        </StageActions>
        <RowFailure>{view.failure}</RowFailure>
      </AttestPane>
    </FocusDesk>
  )
}
