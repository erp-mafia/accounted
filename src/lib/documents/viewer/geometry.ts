import type { Box } from '@/lib/documents/extract/fields'
import { isSideways, type QuarterTurn } from './view'

/**
 * Where a drawn page and a region on it stand in the underlag viewer, under
 * its zoom and rotation. Pure: the drawing (components/invoices/
 * PdfCanvasPreview) and the highlight over it place themselves by these.
 */

export interface Size {
  width: number
  height: number
}

/** A page's size once turned: a quarter turn swaps width and height. */
export function turnedSize(size: Size, rotation: QuarterTurn): Size {
  return isSideways(rotation) ? { width: size.height, height: size.width } : size
}

/**
 * CSS pixels per PDF point for one page: as wide as the area ('width') or
 * wholly inside it ('page'), times the zoom. The page is measured turned.
 */
export function drawScale(page: Size, area: Size, fit: 'page' | 'width', zoom: number, rotation: QuarterTurn): number {
  const turned = turnedSize(page, rotation)
  if (turned.width <= 0 || turned.height <= 0 || area.width <= 0) return 0
  const fitted =
    fit === 'page' && area.height > 0
      ? Math.min(area.width / turned.width, area.height / turned.height)
      : area.width / turned.width
  return fitted * zoom
}

/** Sharp on a retina screen; more only costs memory (a phone caps canvas memory). */
export const MAX_CANVAS_PIXEL_RATIO = 2
/** Device pixels one canvas may hold: a zoomed page stays well under the 16.7M a phone allows. */
export const MAX_CANVAS_PIXELS = 12_000_000

/**
 * Device pixels per CSS pixel for a canvas of this CSS size: the screen's
 * ratio up to MAX_CANVAS_PIXEL_RATIO, lowered for a canvas that would hold
 * more than MAX_CANVAS_PIXELS. A zoomed-in page is then drawn a little
 * softer instead of not at all.
 */
export function canvasPixelRatio(cssWidth: number, cssHeight: number, devicePixelRatio: number): number {
  const ratio = Math.min(devicePixelRatio || 1, MAX_CANVAS_PIXEL_RATIO)
  const area = cssWidth * cssHeight
  if (area <= 0) return ratio
  return Math.min(ratio, Math.sqrt(MAX_CANVAS_PIXELS / area))
}

/** A region of a page as fractions of the page as it is shown (0 to 1 from the top-left corner). */
export interface PageRegion {
  left: number
  top: number
  width: number
  height: number
}

/** Points added around a region, so the highlight does not touch the printed figure. */
const REGION_PADDING = 2

/**
 * Where a region read off a page (PDF points, top-left origin, the page
 * unturned) stands once the page is turned clockwise by `rotation`, as
 * fractions of the turned page. Null when the page has no size or the region
 * lies outside it.
 */
export function regionOnTurnedPage(box: Box, page: Size, rotation: QuarterTurn): PageRegion | null {
  const { width: w, height: h } = page
  if (!(w > 0) || !(h > 0)) return null
  const x0 = Math.max(0, Math.min(box.x0, box.x1) - REGION_PADDING)
  const x1 = Math.min(w, Math.max(box.x0, box.x1) + REGION_PADDING)
  const y0 = Math.max(0, Math.min(box.y0, box.y1) - REGION_PADDING)
  const y1 = Math.min(h, Math.max(box.y0, box.y1) + REGION_PADDING)
  if (!(x1 > x0) || !(y1 > y0)) return null
  switch (rotation) {
    case 0:
      return { left: x0 / w, top: y0 / h, width: (x1 - x0) / w, height: (y1 - y0) / h }
    // A quarter turn clockwise: the left edge becomes the top, (x, y) moves to (h - y, x).
    case 90:
      return { left: (h - y1) / h, top: x0 / w, width: (y1 - y0) / h, height: (x1 - x0) / w }
    case 180:
      return { left: (w - x1) / w, top: (h - y1) / h, width: (x1 - x0) / w, height: (y1 - y0) / h }
    // Three quarters clockwise: (x, y) moves to (y, w - x).
    case 270:
      return { left: y0 / h, top: (w - x1) / w, width: (y1 - y0) / h, height: (x1 - x0) / w }
  }
}

/** Where each page starts down the sheet, pages stacked with `gap` between them. */
export function pageTops(heights: readonly number[], gap: number): number[] {
  const tops: number[] = []
  let y = 0
  for (const height of heights) {
    tops.push(y)
    y += height + gap
  }
  return tops
}

/**
 * The pages (0-based) that reach into the view or within `margin` of it:
 * the ones drawn before anything is shown, while the rest wait until
 * scrolling brings them that close.
 */
export function pagesNear(
  tops: readonly number[],
  heights: readonly number[],
  viewTop: number,
  viewHeight: number,
  margin: number,
): number[] {
  const from = viewTop - margin
  const to = viewTop + viewHeight + margin
  const near: number[] = []
  tops.forEach((top, index) => {
    if (top <= to && top + (heights[index] ?? 0) > from) near.push(index)
  })
  return near
}
