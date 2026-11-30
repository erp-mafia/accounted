'use client'

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'unpdf/pdfjs'
import { Skeleton } from '@/components/ui/skeleton'
import { drawsPdfInPage } from '@/lib/browser/pdf-embed'
import { canvasPixelRatio, drawScale, turnedSize, type Size } from '@/lib/documents/viewer/geometry'
import type { QuarterTurn } from '@/lib/documents/viewer/view'
import { cn } from '@/lib/utils'

/** A resize redraws the pages at their new size once it has settled. */
const RESIZE_SETTLE_MS = 150

type PageSize = Size

/** Where one drawn page stands on the sheet, for what is drawn over it. */
export interface DrawnPage {
  /** CSS pixels from the sheet's top-left corner. */
  left: number
  top: number
  width: number
  height: number
  /** The page itself in PDF points, unturned (its own rotation applied). */
  size: PageSize
}

/** How the pages are shown beyond fitting them: the underlag viewer's zoom and rotation. */
export interface PdfView {
  /** A multiple of the fitted size (1 = fitted); larger pages scroll both ways. */
  zoom?: number
  /** Clockwise quarter turns on top of each page's own rotation. */
  rotation?: QuarterTurn
  /** The 1-based page scrolled to once the file is first drawn. */
  initialPage?: number | null
  /** Drawn over the pages, scrolling with them, given where each page stands. */
  overlay?: (pages: readonly DrawnPage[]) => ReactNode
}

const noSubscribe = () => () => {}

/**
 * True where the PDF previews draw the PDF themselves (lib/browser/pdf-embed).
 * False on the server and during hydration, so the first client render
 * matches the server's; the real answer follows right after.
 */
export function useDrawsPdfInPage(): boolean {
  return useSyncExternalStore(noSubscribe, () => drawsPdfInPage(), () => false)
}

interface PdfCanvasPreviewProps extends PdfView {
  /**
   * The PDF the preview route answered with, as the Blob itself. Never its
   * blob: URL: reading that back is a fetch, and the app's connect-src has no
   * blob:, so Safari and Chrome refuse it and the preview stayed blank
   * (accounted#178).
   */
  file: Blob
  /** 'page': each page fitted inside the box. 'width': each page as wide as the box, scrolling down. */
  fit: 'page' | 'width'
  /** The accessible name of the preview. */
  title: string
  /** The box the preview fills (position and size); it scrolls inside. */
  className?: string
  /** Shown instead of the pages when pdf.js cannot open the file. */
  fallback?: ReactNode
}

/**
 * The invoice PDF drawn by us, page by page, for the browsers that leave an
 * `<object type="application/pdf">` with a blob: URL blank (Safari, every
 * browser on iOS: crm#1689). pdf.js through unpdf's serverless build
 * (`unpdf/pdfjs`, no worker), the renderer the signing page already uses on
 * those browsers (components/signing/SigningDocument.tsx), loaded only when
 * a preview mounts here.
 *
 * Every render draws all pages into fresh canvases and swaps them in when
 * they are done, so an edit (a new Blob) or a resize never blanks the page:
 * the previous drawing stays until the next one is ready.
 */
export function PdfCanvasPreview({
  file,
  fit,
  title,
  className,
  fallback,
  zoom = 1,
  rotation = 0,
  initialPage = null,
  overlay,
}: PdfCanvasPreviewProps) {
  const box = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<{ pdf: PDFDocumentProxy; sizes: PageSize[] } | null>(null)
  const [failed, setFailed] = useState(false)
  const [drawn, setDrawn] = useState(false)
  const [pages, setPages] = useState<DrawnPage[]>([])
  const [area, setArea] = useState<PageSize>({ width: 0, height: 0 })
  // The document the canvases on screen were drawn from: a new drawing of the
  // same one (a zoom, a turn, a resize) keeps the reader's place in it.
  const drawnDoc = useRef<PDFDocumentProxy | null>(null)
  const initialPageRef = useRef(initialPage)

  // Read the bytes and open them with pdf.js; read every page's size up front.
  useEffect(() => {
    let cancelled = false
    let task: PDFDocumentLoadingTask | null = null
    void (async () => {
      try {
        const [bytes, pdfjs] = await Promise.all([file.arrayBuffer(), import('unpdf/pdfjs')])
        const data = new Uint8Array(bytes)
        if (cancelled) return
        task = pdfjs.getDocument({ data, useSystemFonts: true, verbosity: pdfjs.VerbosityLevel.ERRORS })
        const pdf = await task.promise
        const sizes: PageSize[] = []
        for (let number = 1; number <= pdf.numPages; number += 1) {
          const { width, height } = (await pdf.getPage(number)).getViewport({ scale: 1 })
          sizes.push({ width, height })
        }
        if (cancelled) return
        setFailed(false)
        setDoc({ pdf, sizes })
      } catch {
        if (!cancelled) setFailed(true)
      }
    })()
    return () => {
      cancelled = true
      // Destroying the loading task also destroys the document it opened;
      // the canvases already drawn from it stay on screen.
      void task?.destroy()
    }
  }, [file])

  // The box's size; a resize settles before the pages are drawn again.
  useEffect(() => {
    const element = box.current
    if (!element) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let measured = false
    const observer = new ResizeObserver(([entry]) => {
      const next = { width: Math.floor(entry.contentRect.width), height: Math.floor(entry.contentRect.height) }
      if (timer) clearTimeout(timer)
      if (!measured) {
        measured = true
        setArea(next)
        return
      }
      timer = setTimeout(() => setArea(next), RESIZE_SETTLE_MS)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      if (timer) clearTimeout(timer)
    }
  }, [])

  // Draw every page into new canvases, then swap them in at once.
  useEffect(() => {
    const target = sheet.current
    if (!doc || !target || area.width === 0) return
    let cancelled = false
    let task: RenderTask | null = null
    const canvases: HTMLCanvasElement[] = []
    void (async () => {
      for (const [index, size] of doc.sizes.entries()) {
        const scale = drawScale(size, area, fit, zoom, rotation)
        const turned = turnedSize(size, rotation)
        const cssWidth = Math.floor(turned.width * scale)
        const cssHeight = Math.floor(turned.height * scale)
        const ratio = canvasPixelRatio(cssWidth, cssHeight, window.devicePixelRatio || 1)
        const page = await doc.pdf.getPage(index + 1)
        if (cancelled) return
        const viewport = page.getViewport({ scale: scale * ratio, rotation: (page.rotate + rotation) % 360 })
        const canvas = document.createElement('canvas')
        canvas.width = Math.floor(viewport.width)
        canvas.height = Math.floor(viewport.height)
        canvas.style.width = `${cssWidth}px`
        canvas.style.height = `${cssHeight}px`
        // White paper whatever the theme: a document is printed on it.
        canvas.className = 'mx-auto block shrink-0 rounded-lg border border-border bg-white'
        canvases.push(canvas)
        task = page.render({ canvas, viewport })
        await task.promise
        if (cancelled) return
      }
      const scroller = box.current
      const sameDoc = drawnDoc.current === doc.pdf
      // The point in the middle of the view, as a share of the sheet, so a
      // zoom or a turn keeps the reader where they were.
      const middle =
        sameDoc && scroller && scroller.scrollWidth > 0 && scroller.scrollHeight > 0
          ? {
              x: (scroller.scrollLeft + scroller.clientWidth / 2) / scroller.scrollWidth,
              y: (scroller.scrollTop + scroller.clientHeight / 2) / scroller.scrollHeight,
            }
          : null
      const previous = Array.from(target.querySelectorAll('canvas'))
      target.replaceChildren(...canvases)
      release(previous)
      if (scroller && middle) {
        scroller.scrollLeft = middle.x * scroller.scrollWidth - scroller.clientWidth / 2
        scroller.scrollTop = middle.y * scroller.scrollHeight - scroller.clientHeight / 2
      } else if (scroller && !sameDoc && drawnDoc.current === null) {
        // The first drawing of this preview opens at the page asked for.
        const start = initialPageRef.current
        if (start && start > 1 && canvases[start - 1]) scroller.scrollTop = canvases[start - 1].offsetTop
      }
      drawnDoc.current = doc.pdf
      // The page is drawn inside the canvas's border: its content box.
      setPages(
        canvases.map((canvas, index) => ({
          left: canvas.offsetLeft + canvas.clientLeft,
          top: canvas.offsetTop + canvas.clientTop,
          width: canvas.clientWidth,
          height: canvas.clientHeight,
          size: doc.sizes[index],
        })),
      )
      setDrawn(true)
    })().catch(() => {
      // A cancelled draw rejects. A page pdf.js cannot draw keeps the
      // previous drawing, or shows the fallback when there is none.
      if (!cancelled) setFailed(true)
    })
    return () => {
      cancelled = true
      task?.cancel()
      // Canvases this run drew but never showed give their memory back.
      release(canvases.filter((canvas) => !canvas.isConnected))
    }
  }, [doc, area, fit, zoom, rotation])

  return (
    <div ref={box} role="img" aria-label={title} data-ph-mask="" className={cn('relative overflow-auto', className)}>
      {/* As wide as the widest page, at least the box: a zoomed page scrolls sideways. */}
      <div className="relative w-max min-w-full">
        <div ref={sheet} className="flex flex-col gap-3" />
        {overlay && drawn && overlay(pages)}
      </div>
      {failed && !drawn
        ? fallback
        : !drawn && <Skeleton className="absolute inset-0 h-full w-full rounded-lg" />}
    </div>
  )
}

/** Empty canvases, giving their bitmaps' memory back (a zero-size canvas frees it on iOS Safari). */
function release(canvases: HTMLCanvasElement[]) {
  for (const canvas of canvases) {
    canvas.width = 0
    canvas.height = 0
    canvas.remove()
  }
}
