'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import dynamic from 'next/dynamic'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError } from '@/components/ui/empty-state'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
} from '@/components/ui/dialog'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cn, formatDate } from '@/lib/utils'
import { useFormat } from '@/lib/hooks/use-format'
import { openDeferredTab } from '@/lib/browser/deferred-tab'
import { DocumentPreview } from '@/components/bookkeeping/DocumentPreview'
import { isEmptyFile } from '@/lib/core/documents/empty-file'
import { documentPreviewKind } from '@/lib/documents/preview-kind'
import { postDocumentForm } from '@/lib/documents/direct-upload'
import { prepareDocumentUpload } from '@/lib/documents/shrink-image'
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
  InboxIcon,
  LockClosedIcon,
  PhotoIcon,
  PlusIcon,
  TrashIcon,
} from '@/components/icons'
import DocumentUploadZone from '@/components/bookkeeping/DocumentUploadZone'
import type { UploadedFile } from '@/components/bookkeeping/DocumentUploadZone'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useBranding } from '@/lib/branding/brand-context'
import { DOCUMENT_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { knownUnderlagCount, readDocumentsOfReferences } from '@/components/bookkeeping/referenced-underlag'
import { isUnderlag, panelDocument } from '@/components/bookkeeping/underlag-panel'
import type { JournalEntryDetailRead } from '@/lib/bookkeeping/journal-entry-detail-types'
import type { UnderlagReference } from '@/lib/core/bookkeeping/journal-entry-references'

// "Fel verifikation": a dialog, mounted (and its code loaded) when an
// underlag's link is first struck.
const StrikeUnderlagDialog = dynamic(() => import('@/components/bookkeeping/StrikeUnderlagDialog'))

// "Välj från inkorgen": mounted when it is first used, so the picker's code
// loads then and not with every page that lists verifikat.
const InboxDocumentPicker = dynamic(() => import('@/components/bookkeeping/InboxDocumentPicker'))

// The viewer of the panel beside a verifikat (variant 'panel'): its code
// (pdf.js among it) loads when the panel shows a document, not with every
// page that lists verifikat.
const DocumentViewerPane = dynamic(() => import('@/components/bookkeeping/DocumentViewerPane'), {
  loading: () => <Skeleton className="h-full w-full rounded-lg" />,
})

interface DocumentRecord {
  id: string
  file_name: string
  file_size_bytes: number
  mime_type: string | null
  storage_path: string
  created_at: string
  sha256_hash?: string | null
  referenced?: boolean
  /** Set when the link was struck: the document was on the wrong verifikat (lib/documents/strike-link.ts). */
  link_struck_at?: string | null
}

/** The verifikat's underlag: a struck link and an empty file stay listed but are not among them. */
function underlagCount(documents: readonly DocumentRecord[]): number {
  return documents.filter(isUnderlag).length
}

/** GET /api/documents/:id/strike: who struck the link, when, why, and where the copy went. */
interface StrikeRecord {
  struck_at: string
  struck_by_label: string | null
  reason: string | null
  copy: { voucher_series: string | null; voucher_number: number | null } | null
}

interface JournalEntryAttachmentsProps {
  journalEntryId: string
  /**
   * What the verifikat holds after a read: null when a failed read leaves it
   * not known. `complete` is false when one failed, which the list says itself.
   */
  onCountChange?: (count: number | null, complete: boolean) => void
  references?: UnderlagReference[]
  onReferencesRecovered?: (data: Pick<JournalEntryDetailRead, 'references' | 'owned_by'>) => void
  referencesState?: 'loading' | 'error' | 'ready'
  /** The underlag are read (or could not be): how tall the list is, is now known. */
  onRead?: () => void
  /**
   * An upload landed: the parent that supplies `references` reads them again, so the voucher's
   * links and this list come from the same answer (a reference read that failed may answer now).
   */
  onReferencesStale?: () => void
  /**
   * 'section': embedded under a DetailSection kicker that already names the
   * group and states the empty case (the supplier invoice page). Drops the own
   * border, heading and empty line so nothing is said twice; the action
   * buttons and the document list stay. Default keeps the self-contained
   * foldout look used by JournalEntryList.
   *
   * 'panel': as 'section', in the fixed underlag panel of the verifikat
   * page. The underlag itself is shown at once in the viewer under the list,
   * never folded: a row picks which one. Where the panel stands beside
   * the verifikat (a container 960px wide) the viewer fills the panel's
   * height, and a verifikat with none keeps the viewer's place; stacked, the
   * viewer is 60vh and a verifikat with none shows the list's state only.
   */
  variant?: 'default' | 'section' | 'panel'
}

/**
 * The panel's own box and its viewer's (variant 'panel'). Beside the
 * verifikat (the page's @container at 960px) the panel is a fixed-height
 * column: the box is a flex column and the viewer takes what the list leaves.
 * Stacked, the viewer is 60vh, the height a folded preview opened to.
 */
const PANEL_BOX_CLASS = 'flex min-h-0 flex-1 flex-col'
const PANEL_VIEWER_CLASS = 'h-[60vh] @min-[960px]:h-auto @min-[960px]:min-h-64 @min-[960px]:flex-1'
/** A verifikat with no underlag keeps the viewer's place beside it; stacked, the list's state says it. */
const PANEL_VIEWER_EMPTY_CLASS = 'hidden @min-[960px]:block @min-[960px]:min-h-64 @min-[960px]:flex-1'
/** Beside the verifikat a long list scrolls in what the viewer leaves, never past the panel's height. */
const PANEL_LIST_CLASS = '@min-[960px]:min-h-0 @min-[960px]:overflow-y-auto'

export default function JournalEntryAttachments({
  journalEntryId,
  references,
  referencesState = 'ready',
  onReferencesRecovered,
  onCountChange,
  onRead,
  onReferencesStale,
  variant = 'default',
}: JournalEntryAttachmentsProps) {
  const { formatFileSize } = useFormat()
  const panel = variant === 'panel'
  const embedded = variant === 'section' || panel
  const t = useTranslations('journal_attachments')
  const tCommon = useTranslations('common')
  const { appName } = useBranding()
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite, lockedTitle } = useViewerLock()
  const [documents, setDocuments] = useState<DocumentRecord[]>([])
  const [loading, setLoading] = useState(true)
  // The underlag list could not load: said in place with "Försök igen"
  // (Stil v3 states), never an empty list that reads as "no underlag".
  const [loadFailed, setLoadFailed] = useState(false)
  const [expandedDoc, setExpandedDoc] = useState<string | null>(null)
  // The panel's pick: which listed underlag its viewer shows (panelDocument).
  const [pickedDoc, setPickedDoc] = useState<string | null>(null)
  const [showUpload, setShowUpload] = useState(false)
  const [showInboxPicker, setShowInboxPicker] = useState(false)
  const [inboxPickerUsed, setInboxPickerUsed] = useState(false)
  const [uploadFiles, setUploadFiles] = useState<UploadedFile[]>([])

  // Docs listed here are filtered by journal_entry_id, so every row is bound
  // to a verifikation: BFL 7 kap 2§ blocks deletion. "Ta bort" therefore
  // surfaces the educational modal; "Ersätt" goes through createNewVersion()
  // so the original stays in the version chain.
  const [blockedDoc, setBlockedDoc] = useState<DocumentRecord | null>(null)
  const [dialogFailure, setDialogFailure] = useDialogFailure(blockedDoc !== null)
  const [replacingDocId, setReplacingDocId] = useState<string | null>(null)
  const [detachingDocId, setDetachingDocId] = useState<string | null>(null)
  // A download or replace from a row says a failure under that row; a detach
  // or replace started in the "cannot remove" dialog says it in the dialog.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // "Fel verifikation": the underlag whose link is being struck, and the
  // strikes of the links already struck here, read for who, when and why.
  const [strikeDoc, setStrikeDoc] = useState<DocumentRecord | null>(null)
  const [strikes, setStrikes] = useState<Record<string, StrikeRecord>>({})
  const replaceFileInputRef = useRef<HTMLInputElement | null>(null)
  const replaceTargetIdRef = useRef<string | null>(null)
  // The upload zone's own file input: "Lägg till underlag" opens the OS
  // picker in the same click. It used to only toggle the zone, so a second
  // click (the one users made, expecting the picker) closed it again.
  const addFileInputRef = useRef<HTMLInputElement | null>(null)

  const onCountChangeRef = useRef(onCountChange)
  onCountChangeRef.current = onCountChange
  const onReadRef = useRef(onRead)
  onReadRef.current = onRead
  // An instance the parent replaced (a list row remounted after a sweep) may
  // still finish a read: its count is stale and must not reach the parent.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  // Refreshes overlap (an upload's and a strike's): only the latest one
  // started may publish, so an older read that saw a link unstruck cannot
  // land after a newer one that saw it struck.
  const refreshSeqRef = useRef(0)
  const recoveredSeedRef = useRef<typeof references>(undefined)

  const fetchDocuments = useCallback(async (refreshReferences = false) => {
    const seq = ++refreshSeqRef.current
    const latest = () => mountedRef.current && seq === refreshSeqRef.current
    try {
      const [documentsRes, referencesRes] = await Promise.all([
        fetch(`/api/documents?journal_entry_id=${journalEntryId}&current_only=true`),
        // The parent's references when it read them (the voucher's detail read), else their own GET.
        references !== undefined && !refreshReferences ? null : fetch(`/api/bookkeeping/journal-entries/${journalEntryId}/references`),
      ])
      if (!documentsRes.ok) throw new Error(`documents ${documentsRes.status}`)
      const { data: directDocuments } = await documentsRes.json()
      const direct = (directDocuments || []) as DocumentRecord[]
      const directIds = new Set(direct.map((document) => document.id))

      const recovered = referencesRes?.ok
        ? (await referencesRes.json()).data as Pick<JournalEntryDetailRead, 'references' | 'owned_by'> | undefined
        : undefined
      const { documents: referenced, complete: documentsComplete } = await readDocumentsOfReferences<DocumentRecord>(
        (referencesRes ? recovered?.references : references) ?? [], directIds,
      )
      const complete = documentsComplete && (referencesRes ? recovered?.references != null : referencesState === 'ready')
      const allDocuments = [...direct, ...referenced]
      // A struck link stays listed, struck through, with its record: who,
      // when and why (BFL 5 kap 9 §). A record that cannot be read leaves the
      // row struck without it.
      const struck = direct.filter((document) => document.link_struck_at)
      const records = await Promise.all(
        struck.map(async (document) => {
          try {
            const res = await fetch(`/api/documents/${document.id}/strike`)
            if (!res.ok) return null
            const { data } = (await res.json()) as { data: StrikeRecord | null }
            return data ? ([document.id, data] as const) : null
          } catch {
            // The row still reads as struck from its own columns.
            return null
          }
        }),
      )
      if (!latest()) return
      setStrikes(Object.fromEntries(records.filter((record) => record !== null)))
      setDocuments(allDocuments)
      // A struck link or an empty file is not this verifikat's underlag: it does not count.
      onCountChangeRef.current?.(knownUnderlagCount(underlagCount(allDocuments), complete), complete)
      setLoadFailed(!complete)
      if (refreshReferences && recovered?.references != null) {
        recoveredSeedRef.current = recovered.references
        onReferencesRecovered?.(recovered)
      }
    } catch {
      if (latest()) {
        setLoadFailed(true)
        // An earlier answer ("none", say) no longer holds.
        onCountChangeRef.current?.(null, false)
      }
    } finally {
      // A read a newer one replaced says nothing about the list on screen,
      // and must not end the newer read's loading state either.
      if (latest()) {
        setLoading(false)
        onReadRef.current?.()
      }
    }
  }, [journalEntryId, references, referencesState, onReferencesRecovered])

  // The committed callback, for completions that outlive the render that started them (a
  // detach, a replacement, a strike or an inbox link): written after commit, never during a
  // render React may discard.
  const fetchDocumentsRef = useRef(fetchDocuments)
  useEffect(() => {
    fetchDocumentsRef.current = fetchDocuments
  }, [fetchDocuments])
  const refreshLatest = useCallback(() => fetchDocumentsRef.current(), [])
  const onReferencesStaleRef = useRef(onReferencesStale)
  useEffect(() => {
    onReferencesStaleRef.current = onReferencesStale
  }, [onReferencesStale])

  useEffect(() => {
    const recoveredSeed = recoveredSeedRef.current
    recoveredSeedRef.current = undefined
    // The retry already loaded documents for this exact seed.
    if (recoveredSeed && references === recoveredSeed && referencesState === 'ready') return
    void fetchDocuments()
  }, [fetchDocuments, references, referencesState])

  // Refresh documents when uploads complete
  useEffect(() => {
    const allDone = uploadFiles.length > 0 && uploadFiles.every((f) => f.status !== 'uploading')
    const hasUploaded = uploadFiles.some((f) => f.status === 'uploaded')
    if (allDone && hasUploaded) {
      fetchDocuments()
      onReferencesStaleRef.current?.()
      setUploadFiles([])
      setShowUpload(false)
    }
  }, [uploadFiles, fetchDocuments])

  const handleDownload = async (docId: string) => {
    clearRowFailure()
    // Pre-open inside the click's user activation: a window.open after the
    // await is popup-blocked when the signed-URL fetch is slow.
    const tab = openDeferredTab(tCommon('loading'))
    try {
      const res = await fetch(`/api/documents/${docId}`)
      const { data } = await res.json()
      if (!data?.download_url || !tab.navigate(data.download_url)) {
        tab.close()
        failRow(
          docId,
          tab.blocked ? `${t('download_failed')}: ${tCommon('popup_blocked_description', { appName })}` : t('download_failed'),
        )
      }
    } catch {
      tab.close()
      failRow(docId, t('download_failed'))
    }
  }

  // Opens at once: the preview loads from the same-origin inline route, so
  // nothing has to be fetched first. A signed-URL round trip used to sit
  // before the expand with no feedback, and the clicks made while waiting
  // toggled the preview shut again.
  const handlePreviewToggle = (doc: DocumentRecord) => {
    setExpandedDoc((current) => (current === doc.id ? null : doc.id))
  }

  const handleAddClick = () => {
    setShowUpload(true)
    addFileInputRef.current?.click()
  }

  const handleRequestRemove = (doc: DocumentRecord) => {
    setBlockedDoc(doc)
  }

  // A duplicate may be detached (not deleted) only when another directly
  // anchored doc with the SAME content hash remains on the verifikat: the
  // detach_underlag_duplicate RPC enforces sha256 equality, so the button is
  // gated on the same condition. Referenced docs (via a supplier invoice)
  // don't count: they are not anchored to this entry.
  const hasDuplicateSibling = (doc: DocumentRecord) =>
    Boolean(doc.sha256_hash) &&
    documents.some(
      // A struck sibling is not this verifikat's underlag: it neither stays as
      // the one that remains nor counts as the duplicate (the RPC agrees).
      (d) => !d.referenced && !d.link_struck_at && d.id !== doc.id && d.sha256_hash === doc.sha256_hash,
    )

  /** The dialog says it while it is open for this document; otherwise the row does. */
  const failDoc = (docId: string, reason: string) => {
    if (blockedDoc?.id === docId) setDialogFailure(reason)
    else failRow(docId, reason)
  }

  const handleDetach = async (doc: DocumentRecord) => {
    clearRowFailure()
    setDialogFailure(null)
    setDetachingDocId(doc.id)
    try {
      const res = await fetch(`/api/documents/${doc.id}/detach`, { method: 'POST' })
      if (!res.ok) {
        const failure = await res.json().catch(() => null)
        failDoc(doc.id, `${t('detach_failed')}: ${getErrorMessage(failure, { statusCode: res.status, locale: errorLocale })}`)
      } else {
        await fetchDocumentsRef.current()
        setBlockedDoc(null)
      }
    } catch {
      failDoc(doc.id, t('detach_failed'))
    } finally {
      setDetachingDocId(null)
    }
  }

  const handleOpenReplacePicker = (docId: string) => {
    replaceTargetIdRef.current = docId
    replaceFileInputRef.current?.click()
  }

  const handleReplaceFileSelected = async (file: File | null) => {
    const docId = replaceTargetIdRef.current
    replaceTargetIdRef.current = null
    if (replaceFileInputRef.current) {
      replaceFileInputRef.current.value = ''
    }
    if (!file || !docId) return

    clearRowFailure()
    setDialogFailure(null)
    setReplacingDocId(docId)
    try {
      const prepared = await prepareDocumentUpload(file)
      if (!prepared.ok) {
        failDoc(docId, `${t('replace_failed')}: ${prepared.message}`)
        return
      }
      const res = await postDocumentForm(`/api/documents/${docId}/versions`, new FormData(), prepared.file)
      if (!res.ok) {
        const failure = await res.json().catch(() => null)
        failDoc(docId, `${t('replace_failed')}: ${getErrorMessage(failure, { statusCode: res.status, locale: errorLocale })}`)
      } else {
        await fetchDocumentsRef.current()
        setBlockedDoc(null)
      }
    } catch {
      failDoc(docId, t('replace_failed'))
    } finally {
      setReplacingDocId(null)
    }
  }

  if (loading) {
    return (
      // The button row and one document row: what most verifikat resolve into.
      <LateReveal className={embedded ? (panel ? PANEL_BOX_CLASS : undefined) : 'border-t-hairline pt-3 mt-3'} aria-label={t('loading')}>
        <div className={cn('mb-2 flex items-center gap-2', embedded ? 'justify-end' : 'justify-between')}>
          {!embedded && <Skeleton className="h-4 w-20" />}
          <div className="flex items-center gap-2">
            <Skeleton className="h-7 w-36 rounded-md" />
            <Skeleton className="h-7 w-20 rounded-md" />
          </div>
        </div>
        <Skeleton className="h-10 w-full" />
        {/* The viewer's place beside the verifikat, so the panel does not change shape when the list lands. */}
        {panel && <Skeleton className={cn('mt-3 w-full rounded-lg', PANEL_VIEWER_EMPTY_CLASS)} />}
      </LateReveal>
    )
  }

  // The heading counts what the verifikat holds, as onCountChange does.
  const shownUnderlag = underlagCount(documents)
  // The underlag the panel's viewer shows; the list's other rows pick another.
  const inViewer = panel ? panelDocument(documents, pickedDoc) : null

  return (
    <div className={embedded ? (panel ? PANEL_BOX_CLASS : undefined) : 'border-t-hairline pt-3 mt-3'}>
      <input
        ref={replaceFileInputRef}
        type="file"
        accept={DOCUMENT_UPLOAD_ACCEPT}
        className="hidden"
        onChange={(e) => handleReplaceFileSelected(e.target.files?.[0] ?? null)}
      />

      <div className={cn('mb-2 flex items-center gap-2', embedded ? 'justify-end' : 'justify-between')}>
        {!embedded && (
          <h4 className="text-sm font-medium">
            {t('title')} {shownUnderlag > 0 && `(${shownUnderlag})`}
          </h4>
        )}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            onClick={() => {
              setInboxPickerUsed(true)
              setShowInboxPicker(true)
            }}
            disabled={!canWrite}
            title={lockedTitle}
          >
            <InboxIcon className="h-4 w-4" />
            {t('choose_from_inbox')}
          </Button>
          <Button
            variant="outline"
            onClick={handleAddClick}
            disabled={!canWrite}
            title={lockedTitle}
          >
            <PlusIcon className="h-4 w-4" />
            {t('add')}
          </Button>
        </div>
      </div>

      {/* Always mounted so the button can reach its file input; shown once
          the button was used, for drag and drop and the upload progress. */}
      <div className={showUpload ? 'mb-3' : 'hidden'}>
        <DocumentUploadZone
          files={uploadFiles}
          onFilesChange={setUploadFiles}
          journalEntryId={journalEntryId}
          fileInputRef={addFileInputRef}
          disabled={!canWrite}
          compact
        />
      </div>

      {loadFailed && documents.length > 0 && (
        <AttnLine className="mb-2" action={{ label: tCommon('retry'), onClick: () => { void fetchDocuments(true) } }}>
          {t('load_incomplete')}
        </AttnLine>
      )}
      {loadFailed && documents.length === 0 ? (
        <LoadError title={t('load_failed')} onRetry={() => { void fetchDocuments(true) }} />
      ) : documents.length === 0 && referencesState !== 'ready' ? (
        referencesState === 'loading' ? <LateReveal aria-label={t('loading')}><Skeleton className="h-8 w-full" /></LateReveal> : null
      ) : documents.length === 0 && !showUpload ? (
        !embedded && (
          <p className="text-sm text-muted-foreground py-1">
            {t('empty')}
          </p>
        )
      ) : (
        <div className={cn('space-y-1', panel && PANEL_LIST_CLASS)}>
          {documents.map((doc) => {
            const isReplacing = replacingDocId === doc.id
            const kind = documentPreviewKind(doc.mime_type, doc.file_name)
            const previewable = kind === 'pdf' || kind === 'image'
            const isExpanded = expandedDoc === doc.id
            const struck = Boolean(doc.link_struck_at)
            const strike = strikes[doc.id]
            const empty = isEmptyFile(doc)
            const preview = previewable ? (
              <DocumentPreview
                src={`/api/documents/${doc.id}/inline`}
                kind={kind}
                label={doc.file_name}
                className="h-[60vh] w-full rounded-lg bg-control shadow-raised"
                imageClassName="max-h-48 rounded-lg object-contain"
                fallback={
                  <button
                    type="button"
                    onClick={() => handleDownload(doc.id)}
                    className="block px-4 py-2 text-sm text-muted-foreground underline"
                  >
                    {t('download')}
                  </button>
                }
              />
            ) : null
            const shownInPanel = inViewer?.id === doc.id
            return (
              <div key={doc.id}>
                <div className={cn('flex items-center gap-2 text-sm py-1.5 px-2 rounded-sm', shownInPanel ? 'bg-secondary' : 'bg-muted/50')}>
                  {panel ? (
                    // The panel shows the underlag at once, never folded: a
                    // row picks which one its viewer shows, whatever the kind
                    // (one it cannot draw says so there, with a new tab).
                    <button
                      type="button"
                      onClick={() => setPickedDoc(doc.id)}
                      aria-pressed={shownInPanel}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-primary transition-colors"
                    >
                      {kind === 'image' ? (
                        <PhotoIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                      ) : (
                        <DocumentTextIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                      )}
                      <span className={cn('truncate flex-1', struck && 'line-through text-muted-foreground')}>{doc.file_name}</span>
                    </button>
                  ) : previewable ? (
                    // The chevron, the icon and the file name are one toggle:
                    // the 16 px chevron alone was the most rage-clicked target
                    // on /bookkeeping.
                    <button
                      type="button"
                      onClick={() => handlePreviewToggle(doc)}
                      aria-expanded={isExpanded}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-primary transition-colors"
                    >
                      {isExpanded ? (
                        <ChevronUpIcon className="h-4 w-4 shrink-0" />
                      ) : (
                        <ChevronDownIcon className="h-4 w-4 shrink-0" />
                      )}
                      {!isExpanded && (
                        kind === 'image' ? (
                          <PhotoIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                        ) : (
                          <DocumentTextIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                        )
                      )}
                      {/* The accessible name is the action plus the visible file name; no attribute carries the name (replay records attributes as-is). */}
                      <span className="sr-only">{t(isExpanded ? 'hide_preview' : 'show_preview')}: </span>
                      <span className={cn('truncate flex-1', struck && 'line-through text-muted-foreground')}>{doc.file_name}</span>
                    </button>
                  ) : (
                    <>
                      <DocumentTextIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                      <span className={cn('truncate flex-1', struck && 'line-through text-muted-foreground')}>{doc.file_name}</span>
                    </>
                  )}
                  {struck && (
                    <Badge variant="secondary" className="shrink-0">
                      {t('struck_badge')}
                    </Badge>
                  )}
                  {empty && (
                    <Badge variant="secondary" className="shrink-0">
                      {t('empty_file_badge')}
                    </Badge>
                  )}
                  {doc.referenced && (
                    <Badge variant="secondary" className="shrink-0">
                      {t('via_supplier_invoice')}
                    </Badge>
                  )}
                  <span className="text-xs text-muted-foreground shrink-0">
                    {formatFileSize(doc.file_size_bytes)}
                  </span>

                  {!doc.referenced && !struck && (
                    <>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="shrink-0"
                        onClick={() => handleOpenReplacePicker(doc.id)}
                        loading={isReplacing}
                        disabled={!canWrite}
                        title={lockedTitle ?? t('replace')}
                        aria-label={t('replace')}
                      >
                        {!isReplacing && <ArrowPathIcon className="h-3 w-3" />}
                      </Button>

                      <Button
                        variant="ghost"
                        size="icon"
                        className="shrink-0"
                        onClick={() => handleRequestRemove(doc)}
                        disabled={!canWrite}
                        title={lockedTitle ?? t('remove')}
                        aria-label={t('remove')}
                      >
                        <TrashIcon className="h-4 w-4" />
                      </Button>
                    </>
                  )}

                  <Button
                    variant="ghost"
                    size="icon"
                    className="shrink-0"
                    onClick={() => handleDownload(doc.id)}
                    title={t('download')}
                    aria-label={t('download')}
                  >
                    <ArrowDownTrayIcon className="h-4 w-4" />
                  </Button>
                </div>

                {struck && (
                  <p className="px-2 pt-1 text-xs text-muted-foreground">
                    {strike
                      ? t('struck_record', {
                          date: formatDate(strike.struck_at),
                          who: strike.struck_by_label ?? t('struck_someone'),
                          reason: strike.reason ?? '',
                        })
                      : t('struck_record_date', { date: formatDate(doc.link_struck_at as string) })}
                    {strike?.copy && strike.copy.voucher_number !== null && (
                      <> {t('struck_copy_on', { voucher: formatVoucher(strike.copy) })}</>
                    )}
                  </p>
                )}

                {empty && !struck && (
                  <p className="px-2 pt-1 text-xs text-muted-foreground">{t('empty_file_note')}</p>
                )}

                {isExpanded && previewable && (
                  <div className="px-2 py-2">
                    {kind === 'image' ? (
                      // A photo shows as a small preview: a click opens the
                      // file itself in a new tab, where the browser shows it
                      // at full size and zooms it (as the underlag viewer's
                      // "open in a new tab" does, DocumentViewerPane).
                      <a
                        href={`/api/documents/${doc.id}/inline?original=1`}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={t('open_full_size')}
                        className="inline-block cursor-zoom-in rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {preview}
                        <span className="sr-only">{t('open_full_size')}</span>
                      </a>
                    ) : (
                      preview
                    )}
                  </div>
                )}
                <RowFailure className="px-2 pt-1">{failureFor(doc.id)}</RowFailure>
              </div>
            )
          })}
        </div>
      )}

      {panel && !(loadFailed && documents.length === 0) && (
        <div className={cn('mt-3 min-w-0', inViewer ? PANEL_VIEWER_CLASS : PANEL_VIEWER_EMPTY_CLASS)}>
          {inViewer ? (
            <DocumentViewerPane
              documentId={inViewer.id}
              mime={inViewer.mime_type}
              fileName={inViewer.file_name}
              showName={false}
              className="rounded-lg bg-control shadow-raised"
            />
          ) : (
            // Beside the verifikat the viewer keeps its place; the kicker
            // line above says there is no underlag, so this box says nothing.
            <div aria-hidden="true" className="flex h-full items-center justify-center rounded-lg bg-control shadow-raised">
              <DocumentTextIcon className="h-5 w-5 text-muted-foreground" />
            </div>
          )}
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
              <DialogTitle>{t('remove_blocked_title')}</DialogTitle>
            </div>
            <DialogDescription className="pt-3 text-sm text-muted-foreground">
              {t('remove_blocked_body')}
            </DialogDescription>
          </DialogHeader>

          <div className="rounded-lg p-3 text-sm bg-control shadow-raised">
            <div className="flex items-start gap-2">
              <ExclamationTriangleIcon className="h-4 w-4 text-muted-foreground mt-0.5 shrink-0" />
              <p className="text-muted-foreground">
                {blockedDoc !== null && hasDuplicateSibling(blockedDoc)
                  ? t('detach_hint')
                  : t('remove_blocked_hint')}{' '}
                {t('strike_hint')}
              </p>
            </div>
          </div>

          <DialogFooter>
            {dialogFailure && <DialogFailure>{dialogFailure}</DialogFailure>}
            <Button variant="outline" onClick={() => setBlockedDoc(null)}>
              {t('remove_blocked_cancel_cta')}
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setStrikeDoc(blockedDoc)
                setBlockedDoc(null)
              }}
            >
              {t('strike_cta')}
            </Button>
            {blockedDoc !== null && hasDuplicateSibling(blockedDoc) && (
              <Button
                variant="outline"
                onClick={() => {
                  if (blockedDoc) handleDetach(blockedDoc)
                }}
                loading={blockedDoc !== null && detachingDocId === blockedDoc.id}
              >
                {blockedDoc !== null && detachingDocId === blockedDoc.id ? (
                  t('detaching')
                ) : (
                  t('detach_cta')
                )}
              </Button>
            )}
            <Button
              onClick={() => {
                if (blockedDoc) handleOpenReplacePicker(blockedDoc.id)
              }}
              loading={blockedDoc !== null && replacingDocId === blockedDoc.id}
            >
              {blockedDoc !== null && replacingDocId === blockedDoc.id ? (
                t('replace_uploading')
              ) : (
                t('remove_blocked_replace_cta')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {strikeDoc !== null && (
        <StrikeUnderlagDialog
          open
          onClose={() => setStrikeDoc(null)}
          document={strikeDoc}
          journalEntryId={journalEntryId}
          onStruck={() => void refreshLatest()}
        />
      )}

      {inboxPickerUsed && (
        <InboxDocumentPicker
          open={showInboxPicker}
          onClose={() => setShowInboxPicker(false)}
          journalEntryId={journalEntryId}
          onLinked={refreshLatest}
        />
      )}
    </div>
  )
}
