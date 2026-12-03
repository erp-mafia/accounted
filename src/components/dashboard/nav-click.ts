'use client'

import { useEffect, useEffectEvent } from 'react'

/**
 * A menu click, told to the page it leads to while that page is showing.
 *
 * NavLink answers a click on the link to the page already showing with a
 * refresh from the server, or with a navigation when only the query differs.
 * Either way Next keeps the page mounted, so what the page holds in its own
 * state stays on screen: a document opened in the Inkorg's focus view stayed
 * open under the row that names the list, and the click did nothing visible.
 * A page that keeps a view of its own listens here and shows what the row's
 * address names, as arriving from another page does.
 *
 * Only a mounted page listens, so a click that reaches a listener for its own
 * path is a click on the page already showing.
 */
type Listener = (href: string) => void

const listeners = new Set<Listener>()

/** The path an href leads to, without its query or hash. */
function pathOf(href: string): string {
  return href.split(/[?#]/)[0] ?? ''
}

/** NavLink: a plain click that stays in this tab, on a link with a string href. */
export function announceNavClick(href: string): void {
  for (const listener of [...listeners]) listener(href)
}

/** Hear the menu's clicks on links to `pathname`; the returned function stops listening. */
export function subscribeNavClick(pathname: string, onClick: (href: string) => void): () => void {
  const listener: Listener = (href) => {
    if (pathOf(href) === pathname) onClick(href)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** While mounted, `onClick` gets the href of every menu click on a link to `pathname`. */
export function useNavClickTo(pathname: string, onClick: (href: string) => void): void {
  const handle = useEffectEvent(onClick)
  useEffect(() => subscribeNavClick(pathname, (href) => handle(href)), [pathname])
}
