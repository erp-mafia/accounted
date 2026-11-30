import { isUuid } from '@/lib/invariants/uuid'

/**
 * The underlag in its own window (app/underlag/[id]): a second screen keeps
 * the document while the first holds the form. The window follows the tab
 * that opened it: when that tab shows another document, it says so on a
 * BroadcastChannel and the window switches. Pure.
 *
 * The window reads the document through the same routes as the pane in the
 * app (/api/documents/:id and its inline proxy), so it shows only what the
 * session may read in the active company.
 */

/** The window's name: opening it again reuses the window instead of adding one. */
export const UNDERLAG_WINDOW_NAME = 'underlag'
export const UNDERLAG_CHANNEL = 'underlag-window'
/** The size the window opens at; the person moves it to the other screen. */
export const UNDERLAG_WINDOW_FEATURES = 'popup,width=780,height=1000'

export interface UnderlagWindowMessage {
  type: 'show'
  documentId: string
}

export function underlagWindowHref(documentId: string): string {
  return `/underlag/${encodeURIComponent(documentId)}`
}

export function showMessage(documentId: string): UnderlagWindowMessage {
  return { type: 'show', documentId }
}

/** A message the window acts on, or null for anything else on the channel. */
export function readUnderlagWindowMessage(data: unknown): UnderlagWindowMessage | null {
  if (!data || typeof data !== 'object') return null
  const { type, documentId } = data as { type?: unknown; documentId?: unknown }
  if (type !== 'show' || !isUuid(documentId)) return null
  return { type, documentId }
}
