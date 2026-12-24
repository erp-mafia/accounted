'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
  LockClosedIcon,
  PaperClipIcon,
  PhotoIcon,
  TrashIcon,
} from '@/components/icons'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogFailure,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { EmptyState } from '@/components/ui/empty-state'
import { DocumentPreview } from '@/components/bookkeeping/DocumentPreview'
import { documentPreviewKind } from '@/lib/documents/preview-kind'
import { postDocumentForm } from '@/lib/documents/direct-upload'
import { prepareDocumentUpload } from '@/lib/documents/shrink-image'
import { DOCUMENT_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { useFormat } from '@/lib/hooks/use-format'

interface DocumentRecord {
  id: string
  file_name: string
  file_size_bytes: number
  mime_type: string | null
  storage_path: string
  created_at: string
  download_url?: string
}

interface AttachmentPreviewSheetProps {
  entryId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

// Tri-state integrity result so a transport/parse failure does not get
// collapsed into "valid". Document bytes are immutable (WORM), so once we
// have a definitive valid/invalid we can also memoise across re-opens of
// the sheet: the integrity probe is the most expensive call on this
// surface and there's no need to re-run it for the same document twice in
// a session.
type IntegrityState = 'valid' | 'invalid' | 'error'
const integrityCache = new Map<string, IntegrityState>()

export default function AttachmentPreviewSheet({
  entryId,
  open,
  onOpenChange,
}: AttachmentPreviewSheetProps) {
  const { formatFileSize } = useFormat()
  const t = useTranslations('attachment_preview_sheet')
  const tj = useTranslations('journal_attachments')
  const errorLocale = useLocale() as ErrorLocale
  const [documents, setDocuments] = useState<DocumentRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [integrity, setIntegrity] = useState<Record<string, IntegrityState>>({})

  const [blockedDoc, setBlockedDoc] = useState<DocumentRecord | null>(null)
  // A replace from a row says a failure under that row; from the "cannot
  // remove" dialog, in its footer (never a toast).
  const [dialogFailure, setDialogFailure] = useDialogFailure(blockedDoc !== null)
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [replacingDocId, setReplacingDocId] = useState<string | null>(null)
  const replaceFileInputRef = useRef<HTMLInputElement | null>(null)
  const replaceTargetIdRef = useRef<string | null>(null)

  const fetchAttachments = useCallback(async (id: string) => {
    setLoading(true)
    try {
      const res = await fetch(
        `/api/documents?journal_entry_id=${id}&current_only=true`
      )
      const { data } = await res.json()
      const list: DocumentRecord[] = data || []

      // Pull a signed download_url for each: used by the
      // "open in new tab" link. The iframe/img sources use the
      // same-origin inline proxy and do not need download_url.
      const enriched = await Promise.all(
        list.map(async (doc) => {
          try {
            const r = await fetch(`/api/documents/${doc.id}`)
            const { data: detail } = await r.json()
            return detail?.download_url
              ? { ...doc, download_url: detail.download_url as string }
              : doc
          } catch {
            // no signed link: the document shows through the inline proxy, without "open in new tab"
            return doc
          }
        })
      )
      setDocuments(enriched)

      // Probe storage bytes for PDFs that we haven't already classified in
      // this session. Legacy MCP uploads from before magic-byte validation
      // can have non-PDF bytes stored under mime_type='application/pdf';
      // Chrome's PDF viewer surfaces this as "Failed to load PDF document"
      // only after the user has tried to view the file, so we want a
      // clearer warning up front.
      //
      // Why per-session caching: document bytes are immutable (WORM) once
      // uploaded, so a definitive valid/invalid result never changes for
      // the same document id. Re-running the probe every time the sheet
      // opens would be wasted bandwidth and unnecessary processing of
      // financial documents (GDPR Art. 5(1)(b) data minimisation).
      const seeded: Record<string, IntegrityState> = {}
      const needsProbe: DocumentRecord[] = []
      for (const doc of enriched) {
        if (doc.mime_type !== 'application/pdf') continue
        const cached = integrityCache.get(doc.id)
        if (cached) {
          seeded[doc.id] = cached
        } else {
          needsProbe.push(doc)
        }
      }
      if (Object.keys(seeded).length > 0) {
        setIntegrity(seeded)
      }

      const results = await Promise.all(
        needsProbe.map(async (doc) => {
          try {
            const r = await fetch(`/api/documents/${doc.id}/integrity`)
            if (!r.ok) {
              // Server reachable but returned a non-2xx: treat as unknown.
              // Caching the error would stick across reloads of the sheet,
              // which is not what we want for transient 5xx.
              return [doc.id, 'error' as const, false] as const
            }
            const { data } = await r.json()
            const state: IntegrityState = data?.valid === false ? 'invalid' : 'valid'
            return [doc.id, state, true] as const
          } catch {
            // 'error', as for a non-2xx: the sheet says the check could not complete
            return [doc.id, 'error' as const, false] as const
          }
        })
      )
      const next: Record<string, IntegrityState> = { ...seeded }
      for (const [docId, state, cache] of results) {
        next[docId] = state
        if (cache) integrityCache.set(docId, state)
      }
      setIntegrity(next)
    } catch {
      setDocuments([])
      setIntegrity({})
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open && entryId) {
      fetchAttachments(entryId)
    } else if (!open) {
      setDocuments([])
      setIntegrity({})
      setBlockedDoc(null)
    }
  }, [open, entryId, fetchAttachments])

  const handleOpenReplacePicker = (docId: string) => {
    replaceTargetIdRef.current = docId
    replaceFileInputRef.current?.click()
  }

  /** The dialog says it while it is open for this document; otherwise the document's row does. */
  const failDoc = (docId: string, reason: string) => {
    if (blockedDoc?.id === docId) setDialogFailure(reason)
    else failRow(docId, reason)
  }

  const handleReplaceFileSelected = async (file: File | null) => {
    const docId = replaceTargetIdRef.current
    replaceTargetIdRef.current = null
    if (replaceFileInputRef.current) {
      replaceFileInputRef.current.value = ''
    }
    if (!file || !docId || !entryId) return

    clearRowFailure()
    setDialogFailure(null)
    setReplacingDocId(docId)
    try {
      const prepared = await prepareDocumentUpload(file)
      if (!prepared.ok) {
        failDoc(docId, `${tj('replace_failed')}: ${prepared.message}`)
        return
      }
      const res = await postDocumentForm(`/api/documents/${docId}/versions`, new FormData(), prepared.file)
      if (!res.ok) {
        const failure = await res.json().catch(() => null)
        failDoc(docId, `${tj('replace_failed')}: ${getErrorMessage(failure, { statusCode: res.status, locale: errorLocale })}`)
      } else {
        await fetchAttachments(entryId)
        setBlockedDoc(null)
      }
    } catch {
      failDoc(docId, tj('replace_failed'))
    } finally {
      setReplacingDocId(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="document">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
        </DialogHeader>

        <input
          ref={replaceFileInputRef}
          type="file"
          accept={DOCUMENT_UPLOAD_ACCEPT}
          className="hidden"
          onChange={(e) => handleReplaceFileSelected(e.target.files?.[0] ?? null)}
        />

        {loading ? (
          <LateReveal className="space-y-3">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-[60vh] w-full rounded-lg" />
          </LateReveal>
        ) : documents.length === 0 ? (
          <EmptyState icon={PaperClipIcon} title={t('empty')} />
        ) : (
          <div className="space-y-6">
            {documents.map((doc) => {
              const inlineSrc = `/api/documents/${doc.id}/inline`
              const kind = documentPreviewKind(doc.mime_type, doc.file_name)
              const previewable = kind === 'pdf' || kind === 'image'
              const isReplacing = replacingDocId === doc.id
              return (
                <div key={doc.id} className="space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-2">
                      {kind === 'image' ? (
                        <PhotoIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                      ) : (
                        <DocumentTextIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                      )}
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">
                          {doc.file_name}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {formatFileSize(doc.file_size_bytes)}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => handleOpenReplacePicker(doc.id)}
                        loading={isReplacing}
                        title={t('replace')}
                        aria-label={t('replace')}
                      >
                        {!isReplacing && <ArrowPathIcon className="h-3.5 w-3.5" />}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setBlockedDoc(doc)}
                        title={t('remove')}
                        aria-label={t('remove')}
                      >
                        <TrashIcon className="h-4 w-4" />
                      </Button>
                      {doc.download_url && (
                        <a
                          href={doc.download_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
                        >
                          <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" />
                          {t('open_in_new_tab')}
                        </a>
                      )}
                    </div>
                  </div>
                  <RowFailure>{failureFor(doc.id)}</RowFailure>

                  {kind === 'pdf' && integrity[doc.id] === 'invalid' && (
                    <div className="flex h-[70vh] w-full flex-col items-center justify-center gap-4 rounded-lg p-6 text-center bg-control shadow-raised">
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted">
                        <ExclamationTriangleIcon className="h-5 w-5 text-attn" />
                      </div>
                      <div className="max-w-md space-y-2">
                        <p className="text-sm font-medium">{t('corrupt_title')}</p>
                        <p className="text-sm text-muted-foreground">{t('corrupt_body')}</p>
                      </div>
                      <Button
                        onClick={() => handleOpenReplacePicker(doc.id)}
                        loading={isReplacing}
                      >
                        {isReplacing ? (
                          tj('replace_uploading')
                        ) : (
                          t('corrupt_replace_cta')
                        )}
                      </Button>
                    </div>
                  )}

                  {kind === 'pdf' && integrity[doc.id] !== 'invalid' && (
                    <>
                      {integrity[doc.id] === 'error' && (
                        // Non-blocking indicator when the integrity probe
                        // could not complete (network blip, 5xx). The PDF
                        // preview still renders; the user can fall back to
                        // Chrome's own viewer error UI if the bytes are
                        // also corrupt. Surfacing this rather than falling
                        // through silently to "valid" satisfies SOC 2 CC8.1:
                        // failed checks must not be masked.
                        <p className="text-xs text-muted-foreground">
                          {t('integrity_unknown')}
                        </p>
                      )}
                      <DocumentPreview
                        src={inlineSrc}
                        kind="pdf"
                        label={doc.file_name}
                        className="h-[70vh] w-full rounded-lg bg-control shadow-raised"
                        fallback={
                          <div className="flex h-[70vh] w-full items-center justify-center rounded-lg p-4 text-center text-sm text-muted-foreground bg-control shadow-raised">
                            {t('not_previewable')}
                            {doc.download_url && (
                              <>
                                {': '}
                                <a
                                  href={doc.download_url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="underline"
                                >
                                  {t('open_in_new_tab')}
                                </a>
                              </>
                            )}
                          </div>
                        }
                      />
                    </>
                  )}

                  {kind === 'image' && (
                    <div className="overflow-hidden">
                      <DocumentPreview
                        src={inlineSrc}
                        kind="image"
                        label={doc.file_name}
                        className="mx-auto max-h-[70vh] w-full object-contain"
                        fallback={null}
                      />
                    </div>
                  )}

                  {!previewable && (
                    <p className="rounded-lg p-4 text-sm text-muted-foreground bg-control shadow-raised">
                      {t('not_previewable')}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        )}

        <Dialog
          open={blockedDoc !== null}
          onOpenChange={(o) => {
            if (!o) setBlockedDoc(null)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted shrink-0">
                  <LockClosedIcon className="h-5 w-5 text-attn" />
                </div>
                <DialogTitle>{tj('remove_blocked_title')}</DialogTitle>
              </div>
              <DialogDescription className="pt-3 text-sm text-muted-foreground">
                {tj('remove_blocked_body')}
              </DialogDescription>
            </DialogHeader>

            <div className="rounded-lg p-3 text-sm bg-control shadow-raised">
              <div className="flex items-start gap-2">
                <ExclamationTriangleIcon className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
                <p className="text-muted-foreground">{tj('remove_blocked_hint')}</p>
              </div>
            </div>

            <DialogFooter>
              {dialogFailure && <DialogFailure>{dialogFailure}</DialogFailure>}
              <Button variant="outline" onClick={() => setBlockedDoc(null)}>
                {tj('remove_blocked_cancel_cta')}
              </Button>
              <Button
                onClick={() => {
                  if (blockedDoc) handleOpenReplacePicker(blockedDoc.id)
                }}
                loading={blockedDoc !== null && replacingDocId === blockedDoc.id}
              >
                {blockedDoc !== null && replacingDocId === blockedDoc.id ? (
                  tj('replace_uploading')
                ) : (
                  tj('remove_blocked_replace_cta')
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  )
}
