'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import { saveUiState } from '@/lib/ui-state/client'
import { createOrderedSave } from '@/lib/ui-state/ordered-save'

/**
 * Whether the area sidebar is hidden, for a page whose own navigation lives
 * in it: settings draws its section picker on a wide screen too while the
 * sidebar is hidden (components/settings/SettingsShell.tsx). DashboardNav
 * provides it around the page; outside the shell nothing is hidden.
 */
export const NavSideHiddenContext = createContext(false)

export function useIsNavSideHidden(): boolean {
  return useContext(NavSideHiddenContext)
}

/**
 * While no sidebar is drawn (the person hid it, or the byrå cockpit has none)
 * its width is 0 on the document (--side-w, app/globals.css), so --nav-w,
 * where the page starts, is the rail alone for every overlay pinned to the
 * page: the floating bulk bar, the full-height item view, the assistant
 * panel's clamp.
 */
export function useNoSidebarWidth(noSidebar: boolean): void {
  useEffect(() => {
    if (!noSidebar) return
    const root = document.documentElement
    root.style.setProperty('--side-w', '0px')
    return () => {
      root.style.removeProperty('--side-w')
    }
  }, [noSidebar])
}

/**
 * The person's choice to hide the area sidebar, so the page takes the
 * panel's whole width (an invoice and its preview side by side). The rail
 * stays: it switches areas and shows the sidebar again.
 *
 * `initial` is what the layout read with the page (ui_state.nav_side_hidden),
 * so a hidden sidebar is never drawn on first paint. A press shows at once
 * and is stored after, one save at a time in press order
 * (lib/ui-state/ordered-save.ts). A refused save is not put back: the choice
 * is cosmetic, and the next press stores it again.
 */
export function useNavSideHidden(initial: boolean): { hidden: boolean; toggle: () => void } {
  // This tab's own press; null until the first one.
  const [pressed, setPressed] = useState<boolean | null>(null)
  const [save] = useState(() => createOrderedSave<boolean>((nav_side_hidden) => saveUiState({ nav_side_hidden })))
  const hidden = pressed ?? initial

  const toggle = () => {
    const next = !hidden
    setPressed(next)
    void save(next, () => {})
  }

  return { hidden, toggle }
}
