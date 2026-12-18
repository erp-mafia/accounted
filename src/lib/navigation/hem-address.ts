/**
 * Hem's own address. The bare '/' is the app's front door: it opens the start
 * page the person chose for the company (lib/company/start-page.ts), which is
 * Hem only when they chose none. A link that means Hem itself (the menu's row,
 * "back to the list") says so with `?vy=hem`, which always shows Hem, also
 * when the page is reloaded.
 */
export const HEM_HREF = '/?vy=hem'

/**
 * Where a menu row leads. The menu's tree keeps '/' as Hem's identity (its
 * badge, its place among the favourites, the row that lights); followed as a
 * link it is Hem's own address.
 */
export function menuAddress(href: string): string {
  return href === '/' ? HEM_HREF : href
}
