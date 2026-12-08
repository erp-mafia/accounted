import { safeReturnTo } from '@/lib/auth/safe-return-to'
import { isCompanyHomedOnHost, type TeamBrandRef } from '@/lib/company/home-domain'
import { isUuid } from '@/lib/invariants/uuid'

/**
 * The link that opens a named company on a given page:
 * `/oppna/<company id>?next=<path>`.
 *
 * The active company is one value per user (user_preferences), so any other
 * link into the app opens in whichever company the browser had open last. A
 * partner's own app (a byrå's list of its clients, an agent's chat) links
 * with this one instead, and the click lands in that company: a signed-out
 * person signs in first and comes back to the link (the proxy's /login
 * bounce keeps it), a member gets the company opened and is sent on to
 * `next`, and an account without access is told so.
 *
 * The company is switched by the page's own script through the app's one
 * switch (performCompanySwitch, POST /api/company/switch), never during the
 * GET: an image, a fetch or a prefetch of the address changes nothing, and
 * the other open tabs hear of the switch as they do of any other.
 */
export const OPEN_COMPANY_PATH = '/oppna'

/**
 * True for the link's page. The proxy lets it through without an active
 * company (a person with none is told the account has no access, not walked
 * into onboarding) and the first-session books gate never holds it, so the
 * link can always open another company.
 */
export function isOpenCompanyPath(pathname: string): boolean {
  return pathname.startsWith(`${OPEN_COMPANY_PATH}/`)
}

/**
 * Where the link sends the person once the company is open: a path inside
 * the app (safeReturnTo), or null when `next` is absent, empty or points
 * anywhere else. Null means the person's start page in the company.
 */
export function openCompanyDestination(next: unknown): string | null {
  if (typeof next !== 'string') return null
  const path = safeReturnTo(next, '')
  return path === '' ? null : path
}

/**
 * The company the link names: its id as the database writes it (lowercase),
 * or null when the segment is not a company id. Some systems write ids in
 * uppercase; the switch compares the id it saved with the one it was given,
 * so the page passes the stored form on.
 */
export function linkedCompanyId(segment: string): string | null {
  return isUuid(segment) ? segment.toLowerCase() : null
}

/**
 * Whether a person's own action loaded this page: the browser reports a
 * top-level page load that a click or the address bar started
 * (Sec-Fetch-User: ?1). Only the browser sets Sec-Fetch-* headers; no page
 * script can. Then the page switches company by itself. Any other way here
 * (a script on another site sending the tab here, a navigation inside the
 * app, a browser that sends no such headers) asks for one click on the page
 * first, so a company is only ever opened by a person, never by a script.
 */
export function openedByPerson(headers: { get(name: string): string | null }): boolean {
  return (
    headers.get('sec-fetch-mode') === 'navigate' &&
    headers.get('sec-fetch-dest') === 'document' &&
    headers.get('sec-fetch-user') === '?1'
  )
}

/** The link itself, relative to the host it is opened on. */
export function openCompanyHref(companyId: string, destination: string | null): string {
  const base = `${OPEN_COMPANY_PATH}/${encodeURIComponent(companyId)}`
  return destination ? `${base}?next=${encodeURIComponent(destination)}` : base
}

/** The company as the page found it for the signed-in person. */
export interface OpenCompanyTarget {
  /** Display name, null when the company has none. */
  name: string | null
  /** companies.team_id: the byrå team whose brand decides the home domain. */
  teamId: string | null
}

export type OpenCompanyDecision =
  /** Not a member, an archived company or no such company: they read alike. */
  | { kind: 'no_access' }
  /** The company is homed on another domain (WL-01): the same link there. */
  | { kind: 'elsewhere'; domain: string; href: string }
  /**
   * Switch to it in the browser, then go on to the destination. Also when it
   * is already the active company: the switch is what marks the company as
   * chosen this session (COMPANY_PICKED_COOKIE), without which a byrå
   * owner's start page is the cockpit, and it checks the company again just
   * before the page that opens it.
   */
  | { kind: 'switch' }

/**
 * What the link does for this person on this host.
 *
 * Homing (lib/company/home-domain.ts) is a navigation rule: a company is
 * worked in only on its home domain, and sessions are per domain. A company
 * homed elsewhere is never opened here; the page names the domain and links
 * to the same link there, where the person may have to sign in. It is
 * decided after membership, so an outsider learns nothing about where a
 * company lives. Without a home domain to point at (no canonical domain
 * configured) the switch goes ahead and the dashboard's signpost answers, as
 * for any other way into the company.
 */
export function decideOpenCompany(input: {
  companyId: string
  /** The live membership's company, null when there is none. */
  target: OpenCompanyTarget | null
  destination: string | null
  brandByTeam: Map<string, TeamBrandRef>
  /** teams.id of the brand serving the current host, null on the canonical host. */
  hostBrandTeamId: string | null
  canonicalDomain: string
}): OpenCompanyDecision {
  const { target } = input
  if (!target) return { kind: 'no_access' }

  const homed = isCompanyHomedOnHost({
    companyTeamId: target.teamId,
    brandByTeam: input.brandByTeam,
    hostBrandTeamId: input.hostBrandTeamId,
  })
  if (!homed) {
    const brand = target.teamId ? input.brandByTeam.get(target.teamId) : undefined
    const domain = brand?.domain ?? input.canonicalDomain
    if (domain) {
      return {
        kind: 'elsewhere',
        domain,
        href: `https://${domain}${openCompanyHref(input.companyId, input.destination)}`,
      }
    }
  }

  return { kind: 'switch' }
}
