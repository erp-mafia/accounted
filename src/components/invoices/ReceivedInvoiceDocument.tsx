'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { DocumentViewButton } from '@/components/bookkeeping/DocumentViewButton'
import { DocumentTextIcon } from '@/components/icons'
import { FocusDocumentPreview, useDocumentMeta } from '@/components/inkorg/FocusDocumentPreview'
import { EmptyState } from '@/components/ui/empty-state'
import { isUnpreviewableType } from '@/lib/documents/preview-kind'

/**
 * An invoice someone else issued, in the page as the file itself (V7 Inköp:
 * an external document is shown, never redrawn), with the way to open it in
 * full size under it: the supplier's invoice, and the självfaktura a customer
 * made out in the company's name. The same preview the inbox uses; a type no
 * viewer draws (a spreadsheet, a Word file) says so.
 */
export function ReceivedInvoiceDocument({ documentId, openLabel }: { documentId: string; openLabel?: string }) {
  const t = useTranslations('supplier_invoice_editor')
  const [generation, setGeneration] = useState(0)
  const { meta, state } = useDocumentMeta(documentId, generation)
  return (
    <div className="overflow-hidden rounded-lg bg-control shadow-raised">
      {state === 'ready' && isUnpreviewableType(meta?.mime) ? (
        <EmptyState icon={DocumentTextIcon} title={t('underlag_preview_unsupported')} />
      ) : (
        <FocusDocumentPreview
          meta={meta}
          state={state}
          onRetry={() => setGeneration((n) => n + 1)}
          className="h-[70vh] min-h-[420px]"
        />
      )}
      <div className="flex items-center justify-end border-t-hairline px-3 py-2">
        <DocumentViewButton documentId={documentId} label={openLabel} />
      </div>
    </div>
  )
}
