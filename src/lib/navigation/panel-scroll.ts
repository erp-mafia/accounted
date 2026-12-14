/**
 * Where the page panel stands after a page change: the offset a back or
 * forward returns to, or the top.
 *
 * On desktop the page panel (<main id="main-content">) is its own scroll
 * container, so the browser's scroll restoration, which covers the window,
 * never reaches it. MainContainer remembers where the panel stood on each
 * history entry (createPanelScrollSession), notes on popstate that the next
 * page change is a back or forward, and then scrolls to what that entry had
 * instead of the top. Lists read their rows after they mount, so it tries
 * again as the page grows, for a short while, and stops at the person's
 * first scroll, touch, press or key. A link click or router.push still lands
 * at the top. This file is the pure part; MainContainer wires it to the page.
 */

/** Entries remembered; the one used longest ago is dropped beyond this. */
export const PANEL_SCROLL_MEMORY_LIMIT = 100

/** How long a back or forward keeps trying to reach its offset while the page fills in. */
export const PANEL_RESTORE_WINDOW_MS = 2000

/**
 * The history entry an offset belongs to: the path and the query (a list's
 * filters and page), not the hash.
 */
export function panelScrollKey(location: { pathname: string; search: string }): string {
  return `${location.pathname}${location.search}`
}

export interface PanelScrollMemory {
  /** The panel stands at `top` on the entry `key`. */
  save(key: string, top: number): void
  /** The offset the entry `key` was left at, or null when none was seen. */
  saved(key: string): number | null
}

export function createPanelScrollMemory(limit: number = PANEL_SCROLL_MEMORY_LIMIT): PanelScrollMemory {
  const offsets = new Map<string, number>()
  return {
    save(key, top) {
      // Deleted and set again, so the Map's order is the order of last use.
      offsets.delete(key)
      offsets.set(key, Math.max(0, top))
      if (offsets.size > limit) {
        const oldest = offsets.keys().next().value
        if (oldest !== undefined) offsets.delete(oldest)
      }
    },
    saved(key) {
      return offsets.get(key) ?? null
    },
  }
}

/** One per tab: module scope lives as long as the tab's history does. */
export const panelScrollMemory = createPanelScrollMemory()

/** What a popstate noted: the page the back or forward went to, and the offset that entry had. */
export interface PanelTraversal {
  pathname: string
  top: number | null
}

/**
 * Where the panel goes when the page (its pathname) changes: the offset of
 * the entry a back or forward went to, or the top for every other change.
 * A traversal counts only for the page it went to, so a link click after a
 * back that stayed on the same page (a hash or a query) still lands at the top.
 */
export function panelTopOnPageChange(pathname: string, traversal: PanelTraversal | null): number {
  if (traversal && traversal.pathname === pathname && traversal.top !== null) return traversal.top
  return 0
}

/** What the session reads of an address: window.location in the browser. */
export interface PanelLocation {
  pathname: string
  search: string
}

/**
 * The person's own input, on which the session writes down where the panel
 * stands: every navigation a person starts begins with a press or a key.
 */
export const PANEL_PERSON_INPUT_EVENTS = ['pointerdown', 'keydown'] as const

/**
 * One tab's panel history, driven by MainContainer's listeners. The memory
 * holds, per entry, where the panel stood when the person was last on it.
 * The panel's own scroll writes it, and so does each press or key of the
 * person's: the URL can move to an entry with no scroll at all (a query-only
 * push, a list writing its filters into the address), and an offset saved
 * under that URL earlier in the session must not stand in for where the
 * panel is now. A page change that lands at the top writes 0, for the same
 * reason: the panel was often at 0 already, so no scroll event says so.
 */
export interface PanelScrollSession {
  /** The panel scrolled to `top` on the entry the address names (a restore's own tries are not passed in). */
  scrolled(location: PanelLocation, top: number): void
  /** The person pressed or typed while the panel stood at `top`. */
  acted(location: PanelLocation, top: number): void
  /** popstate: a back or forward went to this entry. Its offset is read now, before the old page leaves. */
  traversed(location: PanelLocation): void
  /**
   * The page shown changed to `pathname` while the browser stands at
   * `location`: the offset to restore, or 0 for the top.
   */
  pageChanged(pathname: string, location: PanelLocation): number
}

export function createPanelScrollSession(memory: PanelScrollMemory = panelScrollMemory): PanelScrollSession {
  let traversal: PanelTraversal | null = null
  const remember = (location: PanelLocation, top: number) => memory.save(panelScrollKey(location), top)
  return {
    scrolled: remember,
    acted: remember,
    traversed(location) {
      traversal = { pathname: location.pathname, top: memory.saved(panelScrollKey(location)) }
    },
    pageChanged(pathname, location) {
      // The browser already stands on another page than the one shown: a
      // second back or forward came while the first one's page committed.
      // What was noted belongs to that other page; keep it for when it shows.
      if (location.pathname !== pathname) return 0
      const top = panelTopOnPageChange(pathname, traversal)
      traversal = null
      if (top <= 0) remember(location, 0)
      return top
    },
  }
}

/**
 * One try at reaching `target` in a panel that can scroll to `maxTop` now:
 * where to scroll, and whether that ends the tries. A page still filling in
 * goes as far as it allows and is tried again when it grows, until the
 * window has passed; then it stays as close as it got.
 */
export function panelRestoreStep(
  target: number,
  maxTop: number,
  elapsedMs: number,
): { top: number; done: boolean } {
  const reachable = Math.max(0, maxTop)
  // A pixel of slack: offsets are fractional on scaled screens, heights are whole.
  if (reachable >= target - 1) return { top: target, done: true }
  return { top: reachable, done: elapsedMs >= PANEL_RESTORE_WINDOW_MS }
}

/** The events a restore listens for to know the person took over. */
export const PANEL_RESTORE_INTENT_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta'])

/**
 * Whether an event is the person taking over, which ends a restore at once:
 * a vertical wheel, a touch, a press, or a key. A horizontal wheel (the tail
 * of a trackpad swipe back) and a lone modifier key move nothing.
 */
export function endsPanelRestore(event: { type: string; deltaX?: number; deltaY?: number; key?: string }): boolean {
  switch (event.type) {
    case 'wheel':
      return Math.abs(event.deltaY ?? 0) > Math.abs(event.deltaX ?? 0)
    case 'keydown':
      return !MODIFIER_KEYS.has(event.key ?? '')
    case 'touchstart':
    case 'pointerdown':
      return true
    default:
      return false
  }
}
