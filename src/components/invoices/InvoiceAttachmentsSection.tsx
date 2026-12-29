'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ArchiveBoxIcon, DocumentTextIcon, PaperClipIcon, SpinnerIcon, XMarkIcon } from '@/components/icons'
import { InvoiceArchivePicker, type ArchivedAttachmentPick } from '@/components/invoices/InvoiceArchivePicker'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { Skeleton } from '@/components/ui/skeleton'
import { getErrorMessage, getResponseErrorMessage } from '@/lib/errors/get-error-message'
import { postDocumentForm } from '@/lib/documents/direct-upload'
import { prepareDocumentUpload } from '@/lib/documents/shrink-image'
import { isHostedDeployment } from '@/lib/documents/upload-size'
import { DOCUMENT_UPLOAD_ACCEPT, isAllowedDocumentFile } from '@/lib/documents/upload-types'
import { withContentType } from '@/lib/documents/picked-file'
import {
  MAX_INVOICE_ATTACHMENTS,
  MAX_INVOICE_ATTACHMENTS_TOTAL_BYTES,
  MAX_INVOICE_ATTACHMENT_FILE_BYTES,
  MAX_PEPPOL_ATTACHMENTS_TOTAL_BYTES,
  formatAttachmentSize as formatSize,
  invoiceAttachmentSizeVerdict,
  isPeppolAttachmentFile,
} from '@/lib/invoices/invoice-attachment-limits'

export interface InvoiceAttachmentFile {
  document_id: string
  file_name: string
  file_size_bytes: number | null
}

/**
 * Where the picked files go.
 *  - 'invoice': a saved draft. Each file is attached to it at once (the
 *    invoice page's send dialog, the editor on a saved draft).
 *  - 'staged':  nothing saved yet (the editor's new document, #79). Each
 *    file is uploaded to the archive and held by the caller, which links
 *    them when the send has saved the document (lib/invoices/editor/send-sequence).
 *    `onChange` takes an update so uploads finishing one after another
 *    never overwrite each other.
 */
export type InvoiceAttachmentsTarget =
  | { kind: 'invoice'; invoiceId: string }
  | {
      kind: 'staged'
      files: InvoiceAttachmentFile[]
      onChange: (update: (current: InvoiceAttachmentFile[]) => InvoiceAttachmentFile[]) => void
    }

interface PendingFile {
  key: string
  file_name: string
  file_size_bytes: number
}

let pendingCounter = 0

/**
 * "Bilagor" in a send step (crm#1269): files emailed after the invoice PDF,
 * in the invoice page's send dialog and the editor's confirm alike (#79;
 * offersInvoiceAttachments decides where). Each file is uploaded to the
 * archive (POST /api/documents, the same pipeline and checks as every other
 * upload). On a saved draft it is attached at once, so the list is the
 * invoice's own and survives closing the dialog; before the document exists
 * the caller holds the list (see InvoiceAttachmentsTarget). "Välj från
 * arkivet" attaches a document already in the archive instead, such as a
 * supplier invoice's underlag (accounted#42): the same link, no upload, and
 * the document itself does not move (it keeps its verifikat). Removing a file
 * before the send takes it off the invoice; the upload stays in the archive.
 * After the send the attachments are fixed. On a Peppol send (crm#1545) the
 * files go inside the e-faktura: PDF only, within the Peppol size ceiling.
 */
export function InvoiceAttachmentsSection({
  target,
  disabled = false,
  onBusyChange,
  channel = 'email',
}: {
  target: InvoiceAttachmentsTarget
  disabled?: boolean
  /** True while a file is uploading or being removed: the send waits for it. */
  onBusyChange?: (busy: boolean) => void
  /** The send that carries the files: an email, or an e-faktura over Peppol. */
  channel?: 'email' | 'peppol'
}) {
  const t = useTranslations('invoice_attachments')
  const locale = useLocale() as 'sv' | 'en'
  const inputRef = useRef<HTMLInputElement>(null)
  const invoiceId = target.kind === 'invoice' ? target.invoiceId : null
  const stagedOnChange = target.kind === 'staged' ? target.onChange : null
  const [loading, setLoading] = useState(invoiceId !== null)
  const [linked, setLinked] = useState<InvoiceAttachmentFile[]>([])
  const attached = target.kind === 'staged' ? target.files : linked
  const [pending, setPending] = useState<PendingFile[]>([])
  const [removing, setRemoving] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  const busy = pending.length > 0 || removing !== null
  useEffect(() => {
    onBusyChange?.(busy)
  }, [busy, onBusyChange])

  useEffect(() => {
    // Nothing saved yet: the caller holds the list.
    if (invoiceId === null) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    ;(async () => {
      try {
        const res = await fetch(`/api/invoices/${invoiceId}/attachments`)
        if (!res.ok) throw new Error(await getResponseErrorMessage(res, 'invoice', locale))
        const json = (await res.json()) as { data?: InvoiceAttachmentFile[] }
        if (!cancelled) setLinked(json.data ?? [])
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? getErrorMessage(err, { locale, context: 'invoice' }) : t('load_failed'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [invoiceId, locale, t])

  const usedBytes = attached.reduce((sum, a) => sum + (a.file_size_bytes ?? 0), 0)
  const full = attached.length + pending.length >= MAX_INVOICE_ATTACHMENTS
  // The per-file limit that applies here (#79): the archive's ceiling. Only
  // the photo shrink depends on the deployment.
  const hosted = isHostedDeployment()
  const fileLimitBytes = MAX_INVOICE_ATTACHMENT_FILE_BYTES
  const peppol = channel === 'peppol'
  const totalLimitBytes = peppol ? MAX_PEPPOL_ATTACHMENTS_TOTAL_BYTES : MAX_INVOICE_ATTACHMENTS_TOTAL_BYTES
  const tooLarge = useCallback(
    (file: File) =>
      t('file_too_large', {
        name: file.name,
        size: formatSize(file.size, locale),
        limit: formatSize(fileLimitBytes, locale),
      }),
    [fileLimitBytes, locale, t],
  )

  const uploadAndAttach = useCallback(
    async (file: File, key: string): Promise<string | null> => {
      // A photo over the hosted cap is shrunk here; one that still does not
      // fit gets this dialog's own sentence, with the limit that applies.
      const prepared = await prepareDocumentUpload(file)
      if (!prepared.ok) return tooLarge(file)
      const form = new FormData()
      form.append('upload_source', 'file_upload')
      const upload = await postDocumentForm('/api/documents', form, prepared.file)
      if (!upload.ok) return getResponseErrorMessage(upload, undefined, locale)
      const uploaded = (await upload.json()) as {
        data?: { id?: string; file_name?: string; file_size_bytes?: number | null }
      }
      const documentId = uploaded.data?.id
      if (!documentId) return t('upload_failed', { name: file.name })

      if (stagedOnChange) {
        const entry: InvoiceAttachmentFile = {
          document_id: documentId,
          file_name: uploaded.data?.file_name ?? prepared.file.name,
          file_size_bytes: uploaded.data?.file_size_bytes ?? prepared.file.size,
        }
        // The archive answers a repeated upload with the stored copy: list it once.
        stagedOnChange((current) =>
          current.some((a) => a.document_id === documentId) ? current : [...current, entry],
        )
      } else {
        const link = await fetch(`/api/invoices/${invoiceId}/attachments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ document_ids: [documentId] }),
        })
        if (!link.ok) return getResponseErrorMessage(link, 'invoice', locale)
        const json = (await link.json()) as { data?: InvoiceAttachmentFile[] }
        setLinked(json.data ?? [])
      }
      setPending((current) => current.filter((p) => p.key !== key))
      return null
    },
    [invoiceId, locale, stagedOnChange, t, tooLarge],
  )

  const handleFiles = useCallback(
    async (files: File[]) => {
      setError(null)
      let count = attached.length + pending.length
      let bytes = usedBytes + pending.reduce((sum, p) => sum + p.file_size_bytes, 0)
      // Listed before the files are read: the invoice is not sent without them meanwhile.
      const picked = files.map((file) => ({ file, key: `invoice-attachment-${++pendingCounter}` }))
      setPending((current) => [
        ...current,
        ...picked.map(({ file, key }) => ({ key, file_name: file.name, file_size_bytes: file.size })),
      ])
      const read = await Promise.all(picked.map(async ({ file, key }) => ({ file: await withContentType(file), key })))
      const accepted: Array<{ file: File; key: string }> = []
      for (const { file, key } of read) {
        if (!isAllowedDocumentFile(file)) {
          setError(t('unsupported_type', { name: file.name }))
          continue
        }
        if (peppol && !isPeppolAttachmentFile(file)) {
          setError(t('peppol_pdf_only', { name: file.name }))
          continue
        }
        const verdict = invoiceAttachmentSizeVerdict(file, hosted)
        if (verdict === 'too_large') {
          setError(tooLarge(file))
          continue
        }
        if (count + 1 > MAX_INVOICE_ATTACHMENTS) {
          setError(t('too_many', { count: MAX_INVOICE_ATTACHMENTS }))
          break
        }
        // A photo that is shrunk first uploads at most the per-file limit.
        const uploadBytes = verdict === 'shrink' ? Math.min(file.size, fileLimitBytes) : file.size
        if (bytes + uploadBytes > totalLimitBytes) {
          setError(peppol ? t('peppol_total_too_large', { size: formatSize(totalLimitBytes, locale) }) : t('total_too_large'))
          continue
        }
        count += 1
        bytes += uploadBytes
        accepted.push({ file, key })
      }
      const refused = picked.filter((p) => !accepted.some((a) => a.key === p.key))
      setPending((current) => current.filter((p) => !refused.some((r) => r.key === p.key)))
      // One at a time: the order they were picked is the order they are emailed.
      for (const { file, key } of accepted) {
        let failure: string | null
        try {
          failure = await uploadAndAttach(file, key)
        } catch {
          failure = t('upload_failed', { name: file.name })
        }
        if (failure) {
          setError(failure)
          setPending((current) => current.filter((p) => p.key !== key))
        }
      }
    },
    [attached.length, fileLimitBytes, hosted, locale, peppol, pending, t, tooLarge, totalLimitBytes, uploadAndAttach, usedBytes],
  )

  // Documents already in the archive: linked as they are, in the order picked.
  const attachArchived = useCallback(
    async (docs: ArchivedAttachmentPick[]) => {
      setError(null)
      const fresh = docs.filter((d) => !attached.some((a) => a.document_id === d.document_id))
      if (fresh.length === 0) return
      if (stagedOnChange) {
        stagedOnChange((current) => [
          ...current,
          ...fresh.filter((d) => !current.some((a) => a.document_id === d.document_id)),
        ])
        return
      }
      const waiting = fresh.map((d) => ({
        key: `invoice-attachment-${++pendingCounter}`,
        file_name: d.file_name,
        file_size_bytes: d.file_size_bytes ?? 0,
      }))
      setPending((current) => [...current, ...waiting])
      try {
        const res = await fetch(`/api/invoices/${invoiceId}/attachments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ document_ids: fresh.map((d) => d.document_id) }),
        })
        if (!res.ok) {
          setError(await getResponseErrorMessage(res, 'invoice', locale))
          return
        }
        const json = (await res.json()) as { data?: InvoiceAttachmentFile[] }
        setLinked(json.data ?? [])
      } catch {
        setError(t('link_failed'))
      } finally {
        setPending((current) => current.filter((p) => !waiting.some((w) => w.key === p.key)))
      }
    },
    [attached, invoiceId, locale, stagedOnChange, t],
  )

  const remove = useCallback(
    async (documentId: string) => {
      setError(null)
      // Not attached to anything yet: dropping it from the list is all.
      if (stagedOnChange) {
        stagedOnChange((current) => current.filter((a) => a.document_id !== documentId))
        return
      }
      setRemoving(documentId)
      try {
        const res = await fetch(`/api/invoices/${invoiceId}/attachments/${documentId}`, { method: 'DELETE' })
        if (!res.ok) {
          setError(await getResponseErrorMessage(res, 'invoice', locale))
          return
        }
        setLinked((current) => current.filter((a) => a.document_id !== documentId))
      } catch {
        setError(t('remove_failed'))
      } finally {
        setRemoving(null)
      }
    },
    [invoiceId, locale, stagedOnChange, t],
  )

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <p className="text-sm font-medium">{t('title')}</p>
          <HelpPopover>
            <p>
              {peppol
                ? t('help_what_peppol', { count: MAX_INVOICE_ATTACHMENTS, size: formatSize(totalLimitBytes, locale) })
                : t('help_what', {
                    count: MAX_INVOICE_ATTACHMENTS,
                    fileLimit: formatSize(fileLimitBytes, locale),
                    size: formatSize(totalLimitBytes, locale),
                  })}
            </p>
            <p className="mt-2">{t('help_archive')}</p>
            <p className="mt-2">{t('help_retention')}</p>
          </HelpPopover>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => setPickerOpen(true)}
            disabled={disabled || loading || full}
          >
            <ArchiveBoxIcon className="h-4 w-4" />
            {t('add_from_archive')}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => inputRef.current?.click()}
            disabled={disabled || loading || full}
          >
            <PaperClipIcon className="h-4 w-4" />
            {t('add')}
          </Button>
        </div>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={peppol ? 'application/pdf,.pdf' : DOCUMENT_UPLOAD_ACCEPT}
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? [])
            event.target.value = ''
            if (files.length > 0) void handleFiles(files)
          }}
        />
      </div>

      {peppol && (
        <p className="text-xs text-muted-foreground">
          {t('peppol_hint', { size: formatSize(totalLimitBytes, locale) })}
        </p>
      )}

      {loading ? (
        <Skeleton className="h-4 w-1/2" />
      ) : attached.length + pending.length > 0 ? (
        <ul className="space-y-1">
          {attached.map((a) => (
            <li
              key={a.document_id}
              className="flex min-w-0 items-center gap-2 rounded-sm bg-muted/50 px-2 py-1 text-sm"
            >
              <DocumentTextIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
              {/* data-ph-mask: the file name is user data */}
              <span className="min-w-0 flex-1 truncate" title={a.file_name} data-ph-mask="">
                {a.file_name}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {formatSize(a.file_size_bytes, locale)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('remove', { name: a.file_name })}
                className="shrink-0"
                loading={removing === a.document_id}
                disabled={disabled || removing !== null}
                onClick={() => void remove(a.document_id)}
              >
                <XMarkIcon className="h-4 w-4" />
              </Button>
            </li>
          ))}
          {pending.map((p) => (
            <li
              key={p.key}
              className="flex min-w-0 items-center gap-2 rounded-sm bg-muted/50 px-2 py-1 text-sm text-muted-foreground"
            >
              <SpinnerIcon className="h-4 w-4 shrink-0 animate-spin" aria-label={t('uploading')} />
              <span className="min-w-0 flex-1 truncate" title={p.file_name} data-ph-mask="">
                {p.file_name}
              </span>
              <span className="shrink-0 text-xs tabular-nums">{formatSize(p.file_size_bytes, locale)}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}

      <InvoiceArchivePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        channel={channel}
        attachedIds={attached.map((a) => a.document_id)}
        usedCount={attached.length + pending.length}
        usedBytes={usedBytes + pending.reduce((sum, p) => sum + p.file_size_bytes, 0)}
        onPick={(docs) => void attachArchived(docs)}
      />
    </div>
  )
}
