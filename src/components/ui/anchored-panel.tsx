'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { POPOVER_ENTER_CLASS, POPOVER_ENTER_UP_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'

const GAP = 8
const MARGIN = 8

interface AnchoredPanelProps {
  /** The element the panel opens from: a floating bar, a top-bar button. */
  anchorRef: RefObject<HTMLElement | null>
  open: boolean
  /** Above the anchor (a bar at the bottom of the window) or below it (a button in the top bar). */
  side: 'top' | 'bottom'
  /** Centred on the anchor, or its right edge on the anchor's right edge. */
  align?: 'center' | 'end'
  /** Esc, or a press outside both the panel and the anchor. */
  onDismiss: () => void
  /** The id of the panel's title, for the dialog's name. */
  labelledBy?: string
  /**
   * Move the focus to the panel's first control when it opens: for a panel
   * of choices (reasons to pick). Left out, the focus stays on the anchor,
   * whose next press or Enter is the panel's answer.
   */
  initialFocus?: boolean
  className?: string
  children: ReactNode
}

/**
 * A non-modal floating panel anchored to an element: what a press is about
 * to do, shown on the spot where the hand already is, so the same button can
 * be pressed again to do it. Focus stays where it was (the button that
 * opened it answers Enter), Esc and a press outside close it, and a press on
 * the anchor itself is the anchor's own: it never closes the panel first.
 * It grows away from the anchor and scrolls inside past the window's edge.
 */
export function AnchoredPanel({
  anchorRef,
  open,
  side,
  align = 'center',
  onDismiss,
  labelledBy,
  initialFocus = false,
  className,
  children,
}: AnchoredPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ left: number; edge: number; maxHeight: number } | null>(null)
  const dismiss = useRef(onDismiss)
  useEffect(() => {
    dismiss.current = onDismiss
  })

  const measure = useCallback(() => {
    const anchor = anchorRef.current?.getBoundingClientRect()
    const panel = panelRef.current
    if (!anchor || !panel) return
    const width = panel.offsetWidth
    const wanted = align === 'center' ? anchor.left + anchor.width / 2 - width / 2 : anchor.right - width
    const left = Math.max(MARGIN, Math.min(wanted, window.innerWidth - width - MARGIN))
    // `edge` is the bottom offset above the anchor and the top offset below
    // it, so content that grows pushes away from the anchor, never over it.
    const edge = side === 'top' ? window.innerHeight - anchor.top + GAP : anchor.bottom + GAP
    const maxHeight = side === 'top' ? anchor.top - GAP - MARGIN : window.innerHeight - anchor.bottom - GAP - MARGIN
    setPlace((prev) =>
      prev && prev.left === left && prev.edge === edge && prev.maxHeight === maxHeight ? prev : { left, edge, maxHeight },
    )
  }, [anchorRef, align, side])

  // Placed before it is painted: the first frame is never at the corner.
  useLayoutEffect(() => {
    if (open) measure()
  }, [open, measure])

  useEffect(() => {
    if (!open || !initialFocus) return
    // A frame later: until it is placed the panel is hidden, and a hidden control takes no focus.
    const frame = requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>('button:not([disabled]), input, textarea')?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [open, initialFocus])

  useEffect(() => {
    if (!open) return
    const observer = new ResizeObserver(() => measure())
    if (panelRef.current) observer.observe(panelRef.current)
    if (anchorRef.current) observer.observe(anchorRef.current)
    window.addEventListener('resize', measure)
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || !target.isConnected) return
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      dismiss.current()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      dismiss.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, measure, anchorRef])

  if (!open || typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-labelledby={labelledBy}
      style={{
        left: place?.left ?? 0,
        ...(side === 'top' ? { bottom: place?.edge ?? 0 } : { top: place?.edge ?? 0 }),
        maxHeight: place?.maxHeight,
        visibility: place ? undefined : 'hidden',
      }}
      className={cn(
        POPOVER_SURFACE_CLASS,
        side === 'top' ? POPOVER_ENTER_UP_CLASS : POPOVER_ENTER_CLASS,
        'fixed z-40 max-w-[calc(100vw-1rem)] overflow-y-auto',
        className,
      )}
    >
      {children}
    </div>,
    document.body,
  )
}
