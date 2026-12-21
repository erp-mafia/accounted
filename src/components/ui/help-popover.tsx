'use client'

import { useState, useRef, useEffect, useCallback, useId } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { cn } from '@/lib/utils'
import { POPOVER_ENTER_CLASS, POPOVER_SURFACE_CLASS } from '@/components/ui/popover-surface'

/**
 * Popover body: the page's help text (i18n `help_*` keys per namespace). A
 * function receives `close`, for help that carries an action which opens
 * something else (a dialog) and should take the popover down with it.
 */
export type HelpPopoverContent = React.ReactNode | ((close: () => void) => React.ReactNode)

interface HelpPopoverProps {
  children: HelpPopoverContent
  className?: string
}

/**
 * Page help behind a small "?" (UI-migration convention 7): a 17px circular
 * button right after the H1 opening a popover anchored at the button. No
 * instructional copy in the page flow.
 */
export function HelpPopover({ children, className }: HelpPopoverProps) {
  const tNav = useTranslations('nav')
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ top: 0, left: 0 })
  const panelId = useId()

  const updatePosition = useCallback(() => {
    if (!triggerRef.current || !panelRef.current) return
    const t = triggerRef.current.getBoundingClientRect()
    // The laid-out size: the bounding box is 2% smaller while the panel zooms in.
    const { offsetWidth: width, offsetHeight: height } = panelRef.current
    const margin = 8
    const left = Math.max(margin, Math.min(t.left, window.innerWidth - width - margin))
    const top = Math.min(t.bottom + 6, window.innerHeight - height - margin)
    setPos({ top, left })
  }, [])

  useEffect(() => {
    if (!open) return
    // Move focus into the panel so keyboard and screen-reader users land on
    // the help text instead of staying on the trigger.
    const raf = requestAnimationFrame(() => {
      updatePosition()
      panelRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    function handleClick(e: MouseEvent) {
      const target = e.target as HTMLElement
      if (!target.isConnected) return
      if (
        (!triggerRef.current || !triggerRef.current.contains(target)) &&
        (!panelRef.current || !panelRef.current.contains(target))
      ) {
        setOpen(false)
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    // A modal dialog cancels wheel and touch scrolling outside its own DOM,
    // where this panel lies. Stopped here, the events never reach it and the
    // browser scrolls the panel (as in use-anchored-dropdown.ts).
    const panel = panelRef.current
    const stopPropagation = (e: Event) => e.stopPropagation()
    panel?.addEventListener('wheel', stopPropagation)
    panel?.addEventListener('touchmove', stopPropagation)
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      panel?.removeEventListener('wheel', stopPropagation)
      panel?.removeEventListener('touchmove', stopPropagation)
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={tNav('help')}
        // A dialog skips it for the opening focus (components/ui/dialog-keyboard.ts).
        data-help-trigger=""
        className={cn(
          // The ::after pseudo-element widens the hit area to 44px for touch
          // without changing the 16px visual (Stil v3: a raised dot, 11px "?").
          'relative after:absolute after:-inset-[14px]',
          'inline-flex h-4 w-4 items-center justify-center rounded-full bg-control shadow-raised',
          'text-[11px] font-medium leading-none text-muted-foreground transition-[box-shadow,color] duration-150',
          'hover:shadow-raised-hover hover:text-foreground',
          className,
        )}
      >
        ?
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            id={panelId}
            role="note"
            tabIndex={-1}
            data-help-popover=""
            // Inside a modal dialog the panel is DOM-outside DialogContent:
            // data-dialog-companion keeps a click in it from dismissing the
            // dialog, and pointer-events-auto undoes the modal body lock.
            data-dialog-companion=""
            // data-ph-unmask: page help is static i18n chrome in session replays.
            data-ph-unmask=""
            // Help taller than the screen (a phone, more so on its side) scrolls
            // inside the 8px margins instead of running off the top.
            className={cn('pointer-events-auto fixed z-[60] max-h-[calc(100dvh-16px)] w-[300px] overflow-y-auto p-4 outline-none text-[13px] leading-relaxed', POPOVER_SURFACE_CLASS, POPOVER_ENTER_CLASS)}
            style={{ top: pos.top, left: pos.left }}
          >
            {typeof children === 'function' ? children(() => setOpen(false)) : children}
          </div>,
          document.body,
        )}
    </>
  )
}
