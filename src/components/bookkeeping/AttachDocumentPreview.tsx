'use client'

import { useTranslations } from 'next-intl'
import { ArrowDownIcon, ExclamationTriangleIcon } from '@/components/icons'
import { formatCurrency, formatDate } from '@/lib/utils'
import { isUuid } from '@/lib/invariants/uuid'
import { DocumentViewButton } from './DocumentViewButton'
import DocumentViewerPane from './DocumentViewerPane'

interface AttachDocumentPreviewProps {
  data: Record<string, unknown>
  params: Record<string, unknown>
  /**
   * The Granskning drawer: the document renders inside the review instead of
   * behind a button that opens a new tab, so the pairing can be judged in
   * place (crm#1003). Confirm dialogs and the chat card stay compact.
   */
  detail?: boolean
}

/**
 * Two-card preview for `attach_document_to_transaction` operations. Renders
 * the transaction and the document side by side so the reviewer can confirm
 * the pairing without cross-referencing IDs.
 */
export function AttachDocumentPreview({ data, params, detail = false }: AttachDocumentPreviewProps) {
  const txDescription = (data.transaction_description as string) || '-'
  const txAmount = data.transaction_amount as number | undefined
  const txCurrency = (data.transaction_currency as string) || 'SEK'
  const txDate = data.transaction_date as string | undefined

  const docFileName = (data.document_file_name as string) || '-'
  const docVendor = data.document_vendor_name as string | undefined
  const docAmount = data.document_amount as number | undefined
  const docCurrency = (data.document_currency as string) || txCurrency
  const docInvoiceDate = data.document_invoice_date as string | undefined

  const t = useTranslations('pending')
  const willOverwrite = data.will_overwrite_existing === true
  // The pinned document stays underlag (its inbox item is matched to the
  // row): this one is added beside it, nothing is replaced (crm#1479).
  const addsToExisting = !willOverwrite && data.adds_to_existing === true
  // The row is already booked and its document is the verifikat's underlag:
  // this one joins that verifikat, the posted entry does not change.
  const addsToVerifikat = addsToExisting && data.adds_to_verifikat === true
  const existingDocName = data.existing_document_file_name as string | undefined
  // Fail safe: if the staging tool didn't explicitly assert the existing doc
  // is NOT räkenskapsinformation (i.e. `=== false`), treat overwrite as a
  // BFL 7 kap event. A missing/undefined flag must not silently downgrade
  // the destructive warning.
  const existingIsAccounting =
    willOverwrite && data.existing_document_is_rakenskapsinformation !== false

  const documentId = isUuid(params.document_id) ? params.document_id : null
  const docMimeType = typeof data.document_mime_type === 'string' ? data.document_mime_type : null

  return (
    <div className="space-y-3 text-sm">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <PreviewCard label={t('attach_preview_transaction')}>
          <Row label={t('attach_preview_date')} value={txDate ? formatDate(txDate) : '-'} tabular />
          <Row label={t('attach_preview_description')} value={txDescription} />
          <Row
            label={t('attach_preview_amount')}
            value={typeof txAmount === 'number' ? formatCurrency(txAmount, txCurrency) : '-'}
            tabular
          />
        </PreviewCard>

        <PreviewCard label={t('attach_preview_document')}>
          <Row label={t('attach_preview_file')} value={docFileName} />
          {docVendor && <Row label={t('attach_preview_supplier')} value={docVendor} />}
          {docInvoiceDate && <Row label={t('attach_preview_invoice_date')} value={formatDate(docInvoiceDate)} tabular />}
          {typeof docAmount === 'number' && (
            <Row label={t('attach_preview_amount')} value={formatCurrency(docAmount, docCurrency)} tabular />
          )}
          {documentId && !detail && (
            <div className="pt-1">
              <DocumentViewButton documentId={documentId} />
            </div>
          )}
        </PreviewCard>
      </div>

      {documentId && detail && (
        <DocumentViewerPane
          documentId={documentId}
          mime={docMimeType}
          fileName={docFileName === '-' ? null : docFileName}
          className="h-[56vh]"
        />
      )}

      <div className="flex items-center justify-center text-xs text-muted-foreground">
        <ArrowDownIcon className="h-3.5 w-3.5 mr-1" />
        {t('attach_preview_links_to')}
      </div>

      {willOverwrite && existingIsAccounting && (
        <div className="bg-destructive/8 flex items-start gap-2 rounded-lg p-3 text-sm text-destructive">
          <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">{t('attach_preview_replaces_records_title')}</p>
            <p className="mt-1 text-xs">
              {existingDocName
                ? t('attach_preview_replaces_records', { file: existingDocName })
                : t('attach_preview_replaces_records_unnamed')}
            </p>
          </div>
        </div>
      )}
      {addsToExisting && (
        <div className="rounded-lg p-2 text-xs text-muted-foreground bg-control shadow-raised">
          {addsToVerifikat
            ? existingDocName
              ? t('attach_adds_to_verifikat', { file: existingDocName })
              : t('attach_adds_to_verifikat_unnamed')
            : existingDocName
              ? t('attach_adds_to_existing', { file: existingDocName })
              : t('attach_adds_to_existing_unnamed')}
        </div>
      )}
      {willOverwrite && !existingIsAccounting && (
        <div className="rounded-lg p-2 text-xs text-muted-foreground bg-control shadow-raised">
          {existingDocName
            ? t('attach_preview_replaces', { file: existingDocName })
            : t('attach_preview_replaces_unnamed')}
        </div>
      )}
    </div>
  )
}

function PreviewCard({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg p-3 space-y-1.5 bg-control shadow-raised">
      <p className="text-xs font-medium text-muted-foreground">
        {label}
      </p>
      {children}
    </div>
  )
}

function Row({ label, value, tabular }: { label: string; value: string; tabular?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-xs text-muted-foreground shrink-0">{label}</span>
      <span className={`text-sm ${tabular ? 'tabular-nums' : ''} text-right truncate`}>{value}</span>
    </div>
  )
}
