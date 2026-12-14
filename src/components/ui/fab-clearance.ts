/**
 * How the floating assistant button (AgentTrigger) and the page share the
 * bottom right corner on desktop. Two markers, both read by CSS alone
 * (`body:has(...)`), so nothing is set or cleaned up from an effect and the
 * state can never go stale:
 *
 *   data-agent-fab         on the button itself, while it is rendered.
 *   data-page-bottom-bar   on a bar pinned to the bottom of the page whose
 *                          right end carries an action.
 *
 * The button is 3rem tall and sits 1rem above the viewport bottom, so it
 * occupies the lowest 4rem of the corner. A scroll container that reaches the
 * corner adds AGENT_FAB_CLEARANCE_CLASS: its last row then scrolls clear of
 * the button instead of ending underneath it (crm#1841: a right-aligned
 * footer link under a list was not clickable). A page bottom bar spreads
 * PAGE_BOTTOM_BAR_PROPS: the button lifts above the bar
 * (FAB_ABOVE_BOTTOM_BAR_CLASS) and the clearance grows by the same step, so
 * the end of the page still clears the lifted button.
 *
 * On a phone a fresh button is not shown at all, so the clearance is desktop
 * only. A collapsed handle does show there, and it lifts above a bottom bar
 * too (5.5rem above the bottom nav in AgentTrigger), so it never covers the
 * bar's primary.
 *
 * Those lifts clear a bar of one row. The bulk bar wraps to more rows where
 * its actions do not fit one, so while it is shown it publishes its height
 * (publishPageBottomBarHeight, the one value set from script): the button
 * and the handle then sit 0.5rem above all of it, and the clearance follows.
 * One row is never taller than the lifts allow for, so there nothing moves.
 */
export const AGENT_FAB_PROPS = { 'data-agent-fab': '' } as const

export const PAGE_BOTTOM_BAR_PROPS = { 'data-page-bottom-bar': '' } as const

/** The height a bar that wraps publishes on <html> while it is shown. */
export const PAGE_BOTTOM_BAR_HEIGHT_VAR = '--page-bottom-bar-h'

/** Where a corner button sits on desktop while the page shows a bottom bar. */
export const FAB_ABOVE_BOTTOM_BAR_CLASS =
  'md:[body:has([data-page-bottom-bar])_&]:bottom-[max(5rem,calc(var(--page-bottom-bar-h,0px)+2rem))]'

export const AGENT_FAB_CLEARANCE_CLASS =
  'md:[body:has([data-agent-fab])_&]:pb-20 md:[body:has([data-agent-fab]):has([data-page-bottom-bar])_&]:pb-[max(9rem,calc(var(--page-bottom-bar-h,0px)+6rem))]'

/**
 * Publishes the bar's height for the lifts above until the returned function
 * runs: the body of a ref callback, so it ends when the bar goes.
 */
export function publishPageBottomBarHeight(bar: HTMLElement): () => void {
  const root = document.documentElement
  const publish = () => root.style.setProperty(PAGE_BOTTOM_BAR_HEIGHT_VAR, `${bar.offsetHeight}px`)
  publish()
  const observer = new ResizeObserver(publish)
  observer.observe(bar)
  return () => {
    observer.disconnect()
    root.style.removeProperty(PAGE_BOTTOM_BAR_HEIGHT_VAR)
  }
}
