'use client'

import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'

/**
 * A dialog the person can move by its header, for a form whose fields are
 * checked against what the dialog covers: the supplier card typed from the
 * invoice beside it. `{ over }` also opens it centred over that element
 * (the form) instead of the window, so the document stays in sight without
 * a drag.
 */
export type Movable = boolean | { over: RefObject<HTMLElement | null> }

/** Room kept between a moved panel and the window's edge, in px. */
const EDGE = 8

/**
 * Tailwind's sm. Below it a dialog spans the window, so there is nowhere to
 * move it, and on a phone a drag on the header should scroll.
 */
const MOVABLE_FROM = '(min-width: 640px)'

/** Pressing these in the header uses them; it does not start a move. */
const HEADER_CONTROL = 'button, a, input, select, textarea, [role="button"], [role="tab"], [role="radio"], [role="switch"]'

/**
 * One axis of the offset, held so the panel stays inside the window with
 * EDGE to spare. `start` is the panel's edge with no offset, `size` its
 * extent and `viewport` the window's. A panel bigger than the window keeps
 * its leading edge in sight.
 */
export function clampOffset(offset: number, start: number, size: number, viewport: number): number {
  const min = EDGE - start
  const max = viewport - EDGE - size - start
  if (max < min) return min
  return Math.min(Math.max(offset, min), max)
}

/**
 * The horizontal offset that centres a panel over a target: `panelLeft` and
 * `panelWidth` with no offset, the target's left and width. Clamped like a
 * move.
 */
export function offsetOver(panelLeft: number, panelWidth: number, targetLeft: number, targetWidth: number, viewport: number): number {
  const wanted = targetLeft + targetWidth / 2 - (panelLeft + panelWidth / 2)
  return clampOffset(wanted, panelLeft, panelWidth, viewport)
}

/**
 * The offset once the window has changed size, from the panel's box as it
 * is now (offset included): held inside the window again, or none where
 * the dialog cannot be moved (below sm), since there it could not be moved
 * back.
 */
export function offsetAfterResize(
  offset: { x: number; y: number },
  rect: { left: number; top: number; width: number; height: number },
  viewport: { width: number; height: number },
  movable: boolean,
): { x: number; y: number } {
  if (!movable) return { x: 0, y: 0 }
  return {
    x: clampOffset(offset.x, rect.left - offset.x, rect.width, viewport.width),
    y: clampOffset(offset.y, rect.top - offset.y, rect.height, viewport.height),
  }
}

function movableHere(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(MOVABLE_FROM).matches
}

/**
 * The offset of a movable dialog panel, as the panel's props. The panel
 * mounts on each open, so each open starts where the dialog opens; the
 * offset is a margin, which leaves the panel's own centring translate and
 * its enter animation's transform alone. `place` is the ref of an element
 * directly inside the panel (a ref on the panel itself would have to be
 * merged with the one the dialog forwards).
 */
export function useMovablePanel(movable: Movable | undefined) {
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const overRef = typeof movable === 'object' ? movable.over : null
  const panelRef = useRef<HTMLElement | null>(null)

  // On mount: centred over `over`. Measured from the panel's centre and its
  // layout width, as the enter animation's scale (from the centre) is on.
  const place = useCallback(
    (marker: HTMLElement | null) => {
      const panel = marker?.parentElement ?? null
      panelRef.current = panel
      if (!overRef) return
      const target = overRef.current
      if (!panel || !target || !movableHere()) return
      const box = target.getBoundingClientRect()
      if (box.width === 0) return
      const rect = panel.getBoundingClientRect()
      const left = rect.left + rect.width / 2 - panel.offsetWidth / 2
      const x = offsetOver(left, panel.offsetWidth, box.left, box.width, window.innerWidth)
      if (x !== 0) setOffset({ x, y: 0 })
    },
    [overRef],
  )

  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    const panel = event.currentTarget
    const target = event.target as Element
    // A press in a nested dialog reaches here through the React tree but is
    // not in this panel's DOM.
    if (!movable || event.button !== 0 || !panel.contains(target) || !movableHere()) return
    const header = target.closest('[data-dialog-header]')
    if (!header || !panel.contains(header) || target.closest(HEADER_CONTROL)) return
    // No text selection while the panel follows the pointer.
    event.preventDefault()
    const from = offset
    const rect = panel.getBoundingClientRect()
    const startX = event.clientX
    const startY = event.clientY
    const left = rect.left - from.x
    const top = rect.top - from.y
    const move = (e: PointerEvent) =>
      setOffset({
        x: clampOffset(from.x + e.clientX - startX, left, rect.width, window.innerWidth),
        y: clampOffset(from.y + e.clientY - startY, top, rect.height, window.innerHeight),
      })
    const end = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  // A window that changes size under a moved panel (offsetAfterResize).
  useEffect(() => {
    if (!offset.x && !offset.y) return
    const reclamp = () => {
      const rect = panelRef.current?.getBoundingClientRect()
      const viewport = { width: window.innerWidth, height: window.innerHeight }
      const next = rect ? offsetAfterResize(offset, rect, viewport, movableHere()) : { x: 0, y: 0 }
      if (next.x !== offset.x || next.y !== offset.y) setOffset(next)
    }
    window.addEventListener('resize', reclamp)
    return () => window.removeEventListener('resize', reclamp)
  }, [offset])

  const style: CSSProperties | undefined = offset.x || offset.y ? { marginLeft: offset.x, marginTop: offset.y } : undefined
  return { place, style, onPointerDown }
}
