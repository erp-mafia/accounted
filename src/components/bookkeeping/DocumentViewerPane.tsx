'use client'

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  ArrowsRightLeftIcon,
  DocumentTextIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
  WindowIcon,
} from '@/components/icons'
import { DocumentPreview } from '@/components/bookkeeping/DocumentPreview'
import type { DrawnPage } from '@/components/invoices/PdfCanvasPreview'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/count-tile'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/info-tooltip'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { documentPreviewKind } from '@/lib/documents/preview-kind'
import type { FigureRegion } from '@/lib/documents/extract/booking-figures'
import { regionOnTurnedPage } from '@/lib/documents/viewer/geometry'
import {
  UNDERLAG_CHANNEL,
  UNDERLAG_WINDOW_FEATURES,
  UNDERLAG_WINDOW_NAME,
  showMessage,
  underlagWindowHref,
} from '@/lib/documents/viewer/pop-out'
import {
  VIEWER_ZOOM_FIT,
  canZoomIn,
  canZoomOut,
  turnClockwise,
  viewerKeyAction,
  zoomIn,
  zoomOut,
  zoomPercent,
  type QuarterTurn,
  type ViewerKeyAction,
} from '@/lib/documents/viewer/view'
import { isEditableTarget } from '@/lib/hooks/detail-pager-guards'
import { cn } from '@/lib/utils'

/**
 * The underlag viewer used while booking, so the person can read the figures
 * off a receipt or invoice while filling in the verifikat, and everywhere
 * else a document is shown beside its work.
 *
 * Renders by document id through the same-origin inline proxy
 * (/api/documents/:id/inline). A PDF is drawn by the page (pdf.js, through
 * DrawnPdf), not handed to the browser's own viewer, so the toolbar's zoom
 * and rotation and the mark on a figure work the same on every browser; the
 * new-tab button keeps the browser's viewer one press away. The document is
 * always on white paper, whatever the theme.
 *
 * The toolbar: zoom out, the zoom (pressing it fits the width again), zoom
 * in, rotate, full screen, its own window, a new tab. The keys + - 0 R F do
 * the same while the pointer is over the pane or the focus is in it, never
 * while typing in a field. Zoom and rotation start over with each document.
 *
 * Unlike AttachmentPreviewSheet this is keyed off a document id, not a
 * journal_entry_id: during manual booking the entry does not exist yet.
 */

interface DocumentViewerPaneProps {
  /** Document id. Bytes are served via the same-origin inline proxy. */
  documentId?: string | null
  /** Pre-known mime type. When omitted it's fetched from /api/documents/:id. */
  mime?: string | null
  /** Pre-known signed URL for the "open in new tab" link. Optional. */
  downloadUrl?: string | null
  /** Optional filename: used for mime sniffing on legacy/octet-stream files. */
  fileName?: string | null
  /** Open a PDF at this page (1-based). */
  page?: number | null
  className?: string
  /**
   * A region to mark on the document: where a figure the person points at in
   * the form beside it was read (lib/documents/extract/booking-figures.ts).
   */
  highlight?: FigureRegion | null
  /** Offer "own window"; off inside that window itself. */
  ownWindow?: boolean
  /** Show the file name in the bar; off where a list beside the pane already names and marks the file. */
  showName?: boolean
}

interface ViewState {
  documentId: string | null
  zoom: number
  rotation: QuarterTurn
}

const noSubscribe = () => () => {}

/** Whether the browser lets an element take the whole screen (not on an iPhone). False on the server. */
function useCanFullscreen(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => typeof document !== 'undefined' && document.fullscreenEnabled === true,
    () => false,
  )
}

/** The window this tab opened for the underlag, while it is open. */
let underlagWindow: Window | null = null

function openUnderlagWindow(documentId: string) {
  const opened = window.open(underlagWindowHref(documentId), UNDERLAG_WINDOW_NAME, UNDERLAG_WINDOW_FEATURES)
  if (opened) {
    underlagWindow = opened
    opened.focus()
  }
}

/** The window this tab opened follows it to the document now on screen. */
function followInUnderlagWindow(documentId: string) {
  if (!underlagWindow) return
  if (underlagWindow.closed) {
    underlagWindow = null
    return
  }
  if (typeof BroadcastChannel === 'undefined') return
  const channel = new BroadcastChannel(UNDERLAG_CHANNEL)
  channel.postMessage(showMessage(documentId))
  channel.close()
}

/** The overlay layer an element sits in (a dialog, a menu), or null on the page itself. */
function layerOf(element: Element | null): Element | null {
  return element?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') ?? null
}

function freshView(documentId: string | null): ViewState {
  return { documentId, zoom: VIEWER_ZOOM_FIT, rotation: 0 }
}

export default function DocumentViewerPane({
  documentId,
  mime: mimeProp = null,
  downloadUrl: downloadUrlProp = null,
  fileName: fileNameProp = null,
  page = null,
  className,
  highlight = null,
  ownWindow = true,
  showName = true,
}: DocumentViewerPaneProps) {
  const t = useTranslations('document_viewer')
  const root = useRef<HTMLDivElement>(null)
  // Fetched metadata is tagged with the document id it belongs to, so a stale
  // response for a previously-shown document is ignored rather than flashed.
  const [fetched, setFetched] = useState<
    { id: string; mime: string | null; url: string | null; fileName: string | null } | null
  >(null)
  // Zoom and rotation belong to the document they were set on: the next
  // document opens fitted and upright.
  const shownId = documentId ?? null
  const [view, setView] = useState<ViewState>(() => freshView(shownId))
  const current = view.documentId === shownId ? view : freshView(shownId)
  const [pointerInside, setPointerInside] = useState(false)
  const [focusInside, setFocusInside] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const canFullscreen = useCanFullscreen()

  // Resolve mime / download_url / file name from the documents API only when
  // the caller did not supply a mime (e.g. a pre-linked transaction document).
  // When a mime is provided (fresh upload, inbox preview) we skip the
  // round-trip entirely. setState happens only inside the async callbacks,
  // never synchronously in the effect body (react-hooks/set-state-in-effect).
  useEffect(() => {
    if (!documentId || mimeProp) return
    let cancelled = false
    fetch(`/api/documents/${documentId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled) return
        setFetched({
          id: documentId,
          mime: body?.data?.mime_type ?? null,
          url: body?.data?.download_url ?? null,
          fileName: body?.data?.file_name ?? null,
        })
      })
      .catch(() => {
        // preview is best-effort: record an empty result so we stop "loading"
        if (!cancelled) setFetched({ id: documentId, mime: null, url: null, fileName: null })
      })
    return () => {
      cancelled = true
    }
  }, [documentId, mimeProp])

  // A window this tab opened for the underlag shows what this pane shows.
  useEffect(() => {
    if (documentId && ownWindow) followInUnderlagWindow(documentId)
  }, [documentId, ownWindow])

  useEffect(() => {
    const onChange = () => setFullscreen(root.current !== null && document.fullscreenElement === root.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const fetchedForThis = fetched?.id === documentId ? fetched : null
  const mime = mimeProp ?? fetchedForThis?.mime ?? null
  const downloadUrl = downloadUrlProp ?? fetchedForThis?.url ?? null
  const fileName = fileNameProp ?? fetchedForThis?.fileName ?? null
  const loadingMeta = !!documentId && !mimeProp && !fetchedForThis
  const kind = documentPreviewKind(mime, fileName)
  const viewable = !loadingMeta && (kind === 'pdf' || kind === 'image')

  const toggleFullscreen = () => {
    const element = root.current
    if (!element) return
    // A refused change (the browser's policy, no user gesture) leaves the pane as it is: nothing to undo.
    if (document.fullscreenElement === element) void document.exitFullscreen().catch(() => {}) // stays as it is
    else void element.requestFullscreen?.().catch(() => {}) // stays as it is
  }

  const act = (action: ViewerKeyAction) => {
    if (action === 'fullscreen') {
      toggleFullscreen()
      return
    }
    setView((previous) => {
      const base = previous.documentId === shownId ? previous : freshView(shownId)
      switch (action) {
        case 'zoom_in':
          return { ...base, zoom: zoomIn(base.zoom) }
        case 'zoom_out':
          return { ...base, zoom: zoomOut(base.zoom) }
        case 'fit':
          return { ...base, zoom: VIEWER_ZOOM_FIT }
        case 'rotate':
          return { ...base, rotation: turnClockwise(base.rotation) }
        default:
          return base
      }
    })
  }

  // The viewer's keys, while the pointer is over the pane or the focus is in
  // it, never while typing, and never for a pane under another open layer
  // (a dialog or a menu over the page it sits on).
  const keysLive = !!documentId && (pointerInside || focusInside || fullscreen)
  const actRef = useRef(act)
  useEffect(() => {
    actRef.current = act
  })
  useEffect(() => {
    if (!keysLive) return
    const onKey = (event: KeyboardEvent) => {
      const action = viewerKeyAction({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        defaultPrevented: event.defaultPrevented,
        isComposing: event.isComposing,
        targetIsEditable: isEditableTarget(event.target),
      })
      if (!action) return
      if (action === 'fullscreen' ? !canFullscreen : !viewable) return
      const element = root.current
      if (!element || layerOf(document.activeElement) !== layerOf(element)) return
      event.preventDefault()
      actRef.current(action)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [keysLive, canFullscreen, viewable])

  if (!documentId) {
    return (
      <div
        className={cn(
          'flex h-full w-full items-center justify-center rounded-lg text-sm text-muted-foreground bg-control shadow-raised',
          className,
        )}
      >
        <DocumentTextIcon className="mr-2 h-5 w-5" />
        {t('empty')}
      </div>
    )
  }

  const inlineSrc = `/api/documents/${documentId}/inline`
  // The pane shows a sized preview of a photo; a new tab opens the file itself, from the same origin.
  const newTabHref = downloadUrl ?? `/api/documents/${documentId}/inline?original=1`
  const label = fileName ?? t('header_label')
  const openLink = (
    <a href={newTabHref} target="_blank" rel="noopener noreferrer" className="underline">
      {t('open_in_new_tab')}
    </a>
  )
  const notDrawn = (
    <div className="flex h-full w-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
      {t('not_previewable')}
      {': '}
      <span className="ml-1">{openLink}</span>
    </div>
  )

  return (
    <div
      ref={root}
      className={cn('@container flex h-full w-full flex-col overflow-hidden', fullscreen && 'bg-background', className)}
      onPointerEnter={() => setPointerInside(true)}
      onPointerLeave={() => setPointerInside(false)}
      onFocus={() => setFocusInside(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusInside(false)
      }}
    >
      <div className="flex shrink-0 items-center gap-0.5 border-b-hairline py-1 pl-3 pr-1">
        <span className="mr-auto min-w-0 truncate text-xs text-muted-foreground" data-ph-mask="">
          {showName ? label : <span className="sr-only">{label}</span>}
        </span>
        {viewable && (
          <>
            <ToolButton label={t('zoom_out')} keyHint="-" disabled={!canZoomOut(current.zoom)} onClick={() => act('zoom_out')}>
              <MagnifyingGlassMinusIcon className="h-4 w-4" />
            </ToolButton>
            {/* The zoom itself; pressing it fits the width again. An icon where the pane is narrow. */}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  aria-label={t('fit_width')}
                  aria-keyshortcuts="0"
                  className="px-1.5 text-xs tabular-nums text-muted-foreground"
                  onClick={() => act('fit')}
                >
                  <span className="hidden @sm:inline">{t('zoom_percent', { percent: zoomPercent(current.zoom) })}</span>
                  <ArrowsRightLeftIcon className="h-4 w-4 @sm:hidden" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <KeyTip label={t('fit_width')} keyHint="0" />
              </TooltipContent>
            </Tooltip>
            <ToolButton label={t('zoom_in')} keyHint="+" disabled={!canZoomIn(current.zoom)} onClick={() => act('zoom_in')}>
              <MagnifyingGlassPlusIcon className="h-4 w-4" />
            </ToolButton>
            <ToolButton label={t('rotate')} keyHint="R" onClick={() => act('rotate')}>
              <ArrowPathIcon className="h-4 w-4" />
            </ToolButton>
          </>
        )}
        {canFullscreen && (
          <ToolButton
            label={fullscreen ? t('fullscreen_exit') : t('fullscreen')}
            keyHint={fullscreen ? 'Esc' : 'F'}
            onClick={toggleFullscreen}
          >
            {fullscreen ? <ArrowsPointingInIcon className="h-4 w-4" /> : <ArrowsPointingOutIcon className="h-4 w-4" />}
          </ToolButton>
        )}
        {ownWindow && !fullscreen && (
          // A second screen is a desktop thing: not on a phone or a touch screen.
          <ToolButton
            label={t('own_window')}
            className="max-md:hidden pointer-coarse:hidden"
            onClick={() => openUnderlagWindow(documentId)}
          >
            <WindowIcon className="h-4 w-4" />
          </ToolButton>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon" asChild className="text-muted-foreground">
              <a href={newTabHref} target="_blank" rel="noopener noreferrer" aria-label={t('open_in_new_tab')}>
                <ArrowTopRightOnSquareIcon className="h-4 w-4" />
              </a>
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t('open_in_new_tab')}</TooltipContent>
        </Tooltip>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden bg-background">
        {loadingMeta ? (
          <LateReveal className="p-3">
            <Skeleton className="h-full min-h-[40vh] w-full" />
          </LateReveal>
        ) : viewable ? (
          // PDFs are drawn by the page and images turned in place, so the
          // tools and the marks work alike on every browser.
          <DocumentPreview
            src={inlineSrc}
            kind={kind}
            label={label}
            className="h-full w-full"
            fallback={notDrawn}
            view={{
              zoom: current.zoom,
              rotation: current.rotation,
              initialPage: page,
              overlay: (pages) => <FigureHighlight pages={pages} region={highlight} rotation={current.rotation} />,
            }}
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
            <DocumentTextIcon className="h-5 w-5" />
            <span>{t('not_previewable')}</span>
            {openLink}
          </div>
        )}
      </div>
    </div>
  )
}

/** One quiet icon button of the toolbar, its name in a tooltip with the key, if any. */
function ToolButton({
  label,
  keyHint,
  disabled,
  onClick,
  className,
  children,
}: {
  label: string
  keyHint?: string
  disabled?: boolean
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-keyshortcuts={keyHint === 'Esc' ? 'Escape' : keyHint}
          disabled={disabled}
          onClick={onClick}
          className={cn('text-muted-foreground', className)}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        <KeyTip label={label} keyHint={keyHint} />
      </TooltipContent>
    </Tooltip>
  )
}

function KeyTip({ label, keyHint }: { label: string; keyHint?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {label}
      {keyHint && <Kbd>{keyHint}</Kbd>}
    </span>
  )
}

interface Placement {
  left: number
  top: number
  width: number
  height: number
}

function samePlacement(a: Placement | null, b: Placement | null): boolean {
  if (!a || !b) return a === b
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

/**
 * A soft mark over where a figure was read, on its page, under the zoom and
 * the rotation. It keeps its last place while it fades out, so leaving a line
 * does not make it jump before it goes.
 */
function FigureHighlight({
  pages,
  region,
  rotation,
}: {
  pages: readonly DrawnPage[]
  region: FigureRegion | null
  rotation: QuarterTurn
}) {
  const page = region ? pages[region.page - 1] : undefined
  const onPage = page && region ? regionOnTurnedPage(region.box, page.size, rotation) : null
  const placed: Placement | null =
    page && onPage
      ? {
          left: page.left + onPage.left * page.width,
          top: page.top + onPage.top * page.height,
          width: onPage.width * page.width,
          height: onPage.height * page.height,
        }
      : null
  // The last place the mark stood, kept for the fade out.
  const [last, setLast] = useState<Placement | null>(placed)
  if (placed && !samePlacement(placed, last)) setLast(placed)
  const shown = placed ?? last
  if (!shown) return null
  return (
    <div
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute rounded-sm bg-ring/10 ring-2 ring-ring/60 transition-opacity duration-150 ease-out',
        placed ? 'opacity-100' : 'opacity-0',
      )}
      style={shown}
    />
  )
}
