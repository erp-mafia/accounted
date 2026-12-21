'use client'

import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFailure,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import { formatCurrency, formatDate } from '@/lib/utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  ArrowDownRightIcon,
  ArrowUpRightIcon,
  DocumentTextIcon,
  InboxIcon,
  XMarkIcon,
} from '@/components/icons'
import DocumentUploadZone from '@/components/bookkeeping/DocumentUploadZone'
import type { UploadedFile } from '@/components/bookkeeping/DocumentUploadZone'
import InboxDocumentPicker from '@/components/bookkeeping/InboxDocumentPicker'
import type { AvailableInboxDoc } from '@/components/bookkeeping/InboxDocumentPicker'
import type { TransactionWithInvoice } from './transaction-types'

interface TransactionAttachDocumentDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  transaction: TransactionWithInvoice | null
  onAttached: (transactionId: string, documentId: string) => void
  /** Detach the current pin (#2132). The page owns confirm + DELETE; the
   *  dialog only offers the entry point next to the already-attached hint. */
  onDetach?: (transaction: TransactionWithInvoice) => void
}

/**
 * Standalone "Matcha mot underlag" dialog for the /transactions view: the
 * mirror of the Documents view's TransactionMatchPicker (doc → tx direction).
 * Pick an unconsumed inbox document or upload a new file, then pin it to the
 * transaction via POST /api/transactions/[id]/attach-document. The pin is
 * single-valued (transactions.document_id); for booked rows the route
 * propagates the link onto the verifikation immediately.
 */
export default function TransactionAttachDocumentDialog({
  open,
  onOpenChange,
  transaction,
  onAttached,
  onDetach,
}: TransactionAttachDocumentDialogProps) {
  const t = useTranslations('tx_attach_dialog')
  const tDetach = useTranslations('tx_detach')
  const { toast } = useToast()
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([])
  // The whole dialog takes a dropped file, not only the dashed box.
  const dropSurfaceRef = useRef<HTMLDivElement>(null)
  const [pickedDoc, setPickedDoc] = useState<AvailableInboxDoc | null>(null)
  const [inboxPickerOpen, setInboxPickerOpen] = useState(false)
  const [isAttaching, setIsAttaching] = useState(false)
  // Why the last action failed, said in the footer where it was asked for (never a toast).
  const [failure, setFailure] = useState<string | null>(null)

  if (!transaction) return null

  const isIncome = transaction.amount > 0

  // Single selection: transactions.document_id pins exactly one doc, so an
  // inbox pick replaces any upload and vice versa.
  const selectedDocumentId =
    pickedDoc?.document_id ??
    uploadedFiles.find((f) => f.status === 'uploaded' && f.id)?.id ??
    null

  const reset = () => {
    setUploadedFiles([])
    setPickedDoc(null)
    setInboxPickerOpen(false)
  }

  const handleAttach = async () => {
    setFailure(null)
    if (!selectedDocumentId || isAttaching) return
    setIsAttaching(true)
    try {
      const res = await fetch(`/api/transactions/${transaction.id}/attach-document`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ document_id: selectedDocumentId }),
      })
      if (!res.ok) {
        const json: unknown = await res.json().catch(() => null)
        // The route answers the structured envelope with a Swedish domain
        // message (immutability, locked period): surface it.
        setFailure(`${t('error_toast')}: ${getErrorMessage(json, { statusCode: res.status })}`)
        return
      }
      toast({ title: t('success_toast') })
      // Same event AgentChat and the booking dialog dispatch: flips the inbox
      // card's indicator optimistically without a refetch.
      window.dispatchEvent(
        new CustomEvent('Accounted:transaction-document-linked', {
          detail: { transaction_id: transaction.id, document_id: selectedDocumentId },
        }),
      )
      onAttached(transaction.id, selectedDocumentId)
      reset()
      onOpenChange(false)
    } catch {
      // Network-level failure: fetch rejected before a response existed.
      setFailure(t('error_toast'))
    } finally {
      setIsAttaching(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) reset()
        onOpenChange(o)
      }}
    >
      <DialogContent size="form"
 ref={dropSurfaceRef}
 
 onDragOver={(e) => e.preventDefault()}
 onDrop={(e) => e.preventDefault()}
>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {/* Transaction summary: same block as TransactionBookingDialog */}
        <div className="flex items-center gap-3 rounded-lg p-3 bg-control shadow-raised">
          <div
            className={`h-9 w-9 rounded-full flex items-center justify-center flex-shrink-0 ${
              isIncome
                ? 'text-success'
                : 'text-destructive'
            }`}
          >
            {isIncome ? (
              <ArrowUpRightIcon className="h-4 w-4" />
            ) : (
              <ArrowDownRightIcon className="h-4 w-4" />
            )}
          </div>
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm truncate">{transaction.description}</p>
            <p className="text-xs text-muted-foreground">{formatDate(transaction.date)}</p>
          </div>
          <p className={`font-medium text-sm flex-shrink-0 ${isIncome ? 'text-success' : ''}`}>
            {isIncome ? '+' : ''}
            {formatCurrency(transaction.amount, transaction.currency)}
          </p>
        </div>

        {transaction.document_id && (
          <p className="text-xs text-muted-foreground">
            {t('already_attached_hint')}
            {onDetach && !transaction.journal_entry_id && (
              <>
                {' '}
                <Button
                  type="button"
                  variant="link"
                  className="h-auto p-0 text-xs"
                  disabled={isAttaching}
                  onClick={() => onDetach(transaction)}
                >
                  {tDetach('menu_item')}
                </Button>
              </>
            )}
          </p>
        )}

        <div className="space-y-2">
          <DocumentUploadZone
            files={uploadedFiles}
            onFilesChange={(update) => {
              // One document: a file in the list replaces a pick. The list
              // itself takes the update as it is when it lands
              // (DocumentUploadZone).
              if (update(uploadedFiles).length > 0) setPickedDoc(null)
              setUploadedFiles(update)
            }}
            maxFiles={1}
            compact
            disabled={isAttaching}
            dropSurfaceRef={dropSurfaceRef}
          />
          {pickedDoc && (
            <div className="flex items-center gap-2 text-sm py-1.5 px-2 rounded-sm bg-muted/50">
              <DocumentTextIcon className="h-4 w-4 text-muted-foreground shrink-0" />
              <span className="truncate flex-1">
                {pickedDoc.supplier_name ?? pickedDoc.file_name}
              </span>
              {pickedDoc.amount != null && (
                <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                  {formatCurrency(pickedDoc.amount, pickedDoc.currency ?? 'SEK')}
                </span>
              )}
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0"
                aria-label={t('selected_remove')}
                onClick={() => setPickedDoc(null)}
              >
                <XMarkIcon className="h-4 w-4" />
              </Button>
            </div>
          )}
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={isAttaching}
            onClick={() => setInboxPickerOpen(true)}
          >
            <InboxIcon className="h-4 w-4" />
            {t('pick_existing')}
          </Button>
        </div>

        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" disabled={isAttaching} onClick={() => onOpenChange(false)}>
            {t('cancel')}
          </Button>
          <Button disabled={!selectedDocumentId} loading={isAttaching} onClick={handleAttach}>
            {isAttaching ? t('attaching') : t('confirm')}
          </Button>
        </DialogFooter>

        <InboxDocumentPicker
          open={inboxPickerOpen}
          onClose={() => setInboxPickerOpen(false)}
          onSelect={(doc) => {
            setPickedDoc(doc)
            setUploadedFiles([])
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
