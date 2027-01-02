'use client'

import { usePathname } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { SIEImportHoldBanner } from '@/components/import/SIEImportHoldBanner'
import { isFullBleedEditorPath } from '@/lib/invoices/editor/new-editor-params'
import { useIsConfinedRole } from '@/lib/hooks/use-is-confined-role'
import { AGENT_FAB_CLEARANCE_CLASS } from '@/components/ui/fab-clearance'
import {
  PANEL_PERSON_INPUT_EVENTS,
  PANEL_RESTORE_INTENT_EVENTS,
  PANEL_RESTORE_WINDOW_MS,
  createPanelScrollSession,
  endsPanelRestore,
  panelRestoreStep,
} from '@/lib/navigation/panel-scroll'
import { cn } from '@/lib/utils'

/**
 * The padded canvas (product decision 2026-09-07, PR #2390): no max-width,
 * 24px side padding, and PageHeader restyled into the panel's top bar by the
 * .page-header rules in globals.css. The 16px top padding is what the sticky
 * top bar pulls itself back over (negative margin), so the numbers must stay
 * in step with the CSS. A full-bleed route that shows a plain page (the
 * extension shell) applies it itself.
 */
export const PADDED_CANVAS_CLASS = 'px-4 pb-8 pt-4 md:px-6'

/**
 * Picks the dashboard chrome container based on route. Extension workspaces
 * (/e/*), the /chat app shell and the invoice editor want the full viewport
 * for their own multi-pane layouts; everything else gets the padded
 * full-bleed canvas.
 *
 * Lives in a client component because the parent (dashboard) layout is
 * shared across all dashboard routes. Server-side pathname checks done in
 * the layout don't re-evaluate reliably on soft navigation between sibling
 * routes, so the wrapper class would otherwise stick on whichever branch
 * the first render picked.
 */
export function MainContainer({
  companyId,
  children,
}: {
  companyId: string | null
  children: ReactNode
}) {
  const pathname = usePathname()
  // A confined role never reaches the import: no banner, so no poll
  // of the SIE holds the server refuses every time (for #206).
  const holdCompanyId = useIsConfinedRole() ? null : companyId
  const contentRef = useRef<HTMLDivElement>(null)
  const restoringRef = useRef(false)
  const [scrollSession] = useState(() => createPanelScrollSession())

  // The panel (<main>) is its own scroll container on desktop, so neither
  // Next's scroll-to-top on navigation nor the browser's scroll restoration
  // on back and forward (both target the window) reaches it. Write down
  // where the panel stands on each history entry: on its scroll, and on each
  // press or key of the person's, which also catches an address that moved
  // without a scroll. On popstate, note that the next page change is a back
  // or forward, with the offset that entry had (read now: from here until
  // the page changes, the URL is the new entry's while the old page shows).
  useEffect(() => {
    const main = document.getElementById('main-content')
    if (!main) return
    const onScroll = () => {
      if (!restoringRef.current) scrollSession.scrolled(window.location, main.scrollTop)
    }
    const onPersonInput = () => scrollSession.acted(window.location, main.scrollTop)
    const onPopState = () => scrollSession.traversed(window.location)
    main.addEventListener('scroll', onScroll, { passive: true })
    for (const type of PANEL_PERSON_INPUT_EVENTS) {
      window.addEventListener(type, onPersonInput, { capture: true, passive: true })
    }
    window.addEventListener('popstate', onPopState)
    return () => {
      main.removeEventListener('scroll', onScroll)
      for (const type of PANEL_PERSON_INPUT_EVENTS) window.removeEventListener(type, onPersonInput, true)
      window.removeEventListener('popstate', onPopState)
    }
  }, [scrollSession])

  // On every page change the panel goes to the top, as before, except after
  // a back or forward, which returns to the entry's offset
  // (lib/navigation/panel-scroll.ts). Hash-anchor scrolling still works
  // because pages call scrollIntoView themselves.
  useEffect(() => {
    const main = document.getElementById('main-content')
    if (!main) return
    const top = scrollSession.pageChanged(pathname, window.location)
    if (top <= 0) {
      main.scrollTo(0, 0)
      return
    }
    return restorePanelScroll(main, contentRef.current, top, restoringRef)
  }, [pathname, scrollSession])

  // Full-bleed routes own their own padding + multi-pane layout. They
  // shouldn't sit inside any horizontal padding: that's what causes a
  // visible gap between the dashboard sidebar and the chat-sidebar pane on
  // wide viewports.
  const isFullBleed =
    pathname.startsWith('/e/') ||
    pathname.startsWith('/chat') ||
    isFullBleedEditorPath(pathname)

  if (isFullBleed) {
    return (
      <div key={companyId ?? ''} ref={contentRef} className="h-full">
        <SIEImportHoldBanner companyId={holdCompanyId} />
        {children}
      </div>
    )
  }

  // While the floating assistant button is on screen the bottom padding
  // grows, so the last row of a page scrolls clear of the button (crm#1841).
  return (
    <div key={companyId ?? ''} ref={contentRef} className={cn(PADDED_CANVAS_CLASS, AGENT_FAB_CLEARANCE_CLASS)}>
      <SIEImportHoldBanner companyId={holdCompanyId} />
      {children}
    </div>
  )
}

/**
 * Scrolls the panel towards `target`, again each time the page grows (a list
 * whose rows arrive after it mounts), until panelRestoreStep says done or the
 * person scrolls, touches, presses or types. While it runs, the panel's own
 * scroll events are not remembered: they are these tries, not the person.
 * Returns the stop, for the effect's cleanup.
 */
function restorePanelScroll(
  main: HTMLElement,
  content: HTMLElement | null,
  target: number,
  restoring: { current: boolean },
): () => void {
  const started = performance.now()
  let finished = false
  let observer: ResizeObserver | null = null

  const onIntent = (event: Event) => {
    if (endsPanelRestore(event)) stop()
  }
  const stop = () => {
    if (finished) return
    finished = true
    restoring.current = false
    observer?.disconnect()
    clearTimeout(timer)
    for (const type of PANEL_RESTORE_INTENT_EVENTS) window.removeEventListener(type, onIntent, true)
  }
  const step = (elapsedMs: number) => {
    if (finished) return
    const next = panelRestoreStep(target, main.scrollHeight - main.clientHeight, elapsedMs)
    main.scrollTop = next.top
    if (next.done) stop()
  }

  restoring.current = true
  // The last try: as close as the page allows when the window closes.
  const timer = setTimeout(() => step(PANEL_RESTORE_WINDOW_MS), PANEL_RESTORE_WINDOW_MS)
  for (const type of PANEL_RESTORE_INTENT_EVENTS) {
    window.addEventListener(type, onIntent, { capture: true, passive: true })
  }
  if (content && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(() => step(performance.now() - started))
    observer.observe(content)
  }
  step(0)
  return stop
}
