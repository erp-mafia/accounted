'use client'

import { useTranslations } from 'next-intl'
import { DocumentSheet } from '@/components/decision-inbox/stage-parts'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { Dialog, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { AttestAnswers, AttestPane } from './AttestPane'
import { useAttestView, type AttestOutcome } from './use-attest-view'

/**
 * The attest of one supplier invoice over the page it was asked for on (the
 * invoice list, Hem, the invoice itself): the same view as the Inkorg's
 * Attestera. The picture on the left when there is one, else the facts alone.
 */
export function AttestDialog({
  invoice,
  rejecting = false,
  onClose,
  onDecided,
  onChanged,
}: {
  /** The invoice asked about; null while the dialog is closed. */
  invoice: SupplierInvoiceAttestDue | null
  rejecting?: boolean
  onClose: () => void
  onDecided: (invoice: SupplierInvoiceAttestDue, outcome: AttestOutcome) => void | Promise<void>
  onChanged?: () => void
}) {
  return (
    <Dialog open={invoice !== null} onOpenChange={(open) => !open && onClose()}>
      {invoice && (
        <AttestDialogBody
          key={invoice.supplier_invoice_id}
          invoice={invoice}
          rejecting={rejecting}
          onChanged={onChanged}
          onDecided={async (outcome) => {
            await onDecided(invoice, outcome)
            onClose()
          }}
        />
      )}
    </Dialog>
  )
}

function AttestDialogBody({
  invoice,
  rejecting,
  onDecided,
  onChanged,
}: {
  invoice: SupplierInvoiceAttestDue
  rejecting: boolean
  onDecided: (outcome: AttestOutcome) => Promise<void>
  onChanged?: () => void
}) {
  const t = useTranslations('attest_view')
  const view = useAttestView(invoice, { rejecting, onDecided, onChanged })
  const documentId = view.facts?.document_id ?? null
  return (
    <DialogContent size={documentId ? 'document' : 'form'} radixOpeningFocus>
      <DialogTitle className="sr-only">{t('approve')}</DialogTitle>
      <DialogDescription className="sr-only">{invoice.supplier_name ?? t('supplier')}</DialogDescription>
      <FocusDesk sheet={documentId ? <DocumentSheet documentId={documentId} /> : null} className="pt-1">
        {/* pr-8 keeps the amount clear of the corner X. */}
        <AttestPane invoice={invoice} view={view} headClassName="pr-8" />
      </FocusDesk>
      <DialogFooter>
        {view.failure && <DialogFailure>{view.failure}</DialogFailure>}
        <AttestAnswers view={view} />
      </DialogFooter>
    </DialogContent>
  )
}
