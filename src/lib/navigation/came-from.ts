/**
 * Where a page was opened from, carried in its address (?fran=kallor), so a
 * page filed in another part of the menu leads back to the page that opened
 * it, and that page's menu stays shown, instead of sending the person to the
 * hub the page is filed under. A source's own settings (the bank, Peppol, a
 * payment provider) are filed under Kopplingar, a shop's connection under
 * Importera; opened from Källor they say "Källor" and lead there.
 *
 * Only the origins below are read: the parameter is never a path, so it can
 * never send anyone off the app. The booking screen's ?back does the same
 * for its own pages (components/bookkeeping/BookingScreen.tsx). Pure.
 */
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'

/** The query parameter a link adds so the page it opens leads back. */
export const CAME_FROM_PARAM = 'fran'

/** Källor under Att göra, where the decision inbox is on. */
export const KALLOR_HREF = '/att-gora/kallor'

/** The decision inbox (the Inkorg under Att göra). */
export const DECISION_INBOX_HREF = '/att-gora'

/**
 * The pages a link can say it came from: where the way back leads, and the
 * menu area that stays shown meanwhile (null: the page's own area, as for
 * Inställningar › Källor, which is a settings page itself).
 */
export const CAME_FROM = {
  kallor: { href: KALLOR_HREF, area: 'todo' },
  'installningar-kallor': { href: WAYS_IN_HREF, area: null },
  inkorg: { href: DECISION_INBOX_HREF, area: 'todo' },
} as const satisfies Record<string, { href: string; area: 'todo' | null }>

export type CameFrom = keyof typeof CAME_FROM

/** The origin a parameter value names; null for anything else. */
export function cameFromOf(value: string | null | undefined): CameFrom | null {
  return value != null && Object.hasOwn(CAME_FROM, value) ? (value as CameFrom) : null
}

/** The origin a page itself is, for the links it draws; null for a page that is none. */
export function cameFromForPage(pathname: string): CameFrom | null {
  for (const [from, origin] of Object.entries(CAME_FROM) as Array<[CameFrom, (typeof CAME_FROM)[CameFrom]]>) {
    if (origin.href === pathname) return from
  }
  return null
}

/** `href` with the origin added, keeping its own query and fragment; `href` as it is without one. */
export function withCameFrom(href: string, from: CameFrom | null): string {
  if (!from) return href
  const hashAt = href.indexOf('#')
  const path = hashAt === -1 ? href : href.slice(0, hashAt)
  const hash = hashAt === -1 ? '' : href.slice(hashAt)
  return `${path}${path.includes('?') ? '&' : '?'}${CAME_FROM_PARAM}=${from}${hash}`
}
