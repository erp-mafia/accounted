/**
 * The roles that start from nothing and open only a list of their own: the
 * invoicing role (invoicer-role.ts) and the attest role (attester-role.ts).
 * A surface that treats them alike asks here: the route wrapper's gate, the
 * page redirect, the menu, the palette and the settings rail, and every place
 * that leaves them out of something the rest of the company sees. A rule that
 * is only one of the two roles' stays with that role.
 *
 * Pure, no server imports: the menu bundles it.
 */
import { ATTESTER_HOME, ATTESTER_ROUTE_REFUSAL, attesterRouteAccess, isAttesterPagePath, isAttesterRole } from './attester-role'
import { INVOICER_HOME, INVOICER_ROUTE_REFUSAL, invoicerRouteAccess, isInvoicerPagePath, isInvoicerRole } from './invoicer-role'
import type { CompanyRole } from '@/types'
import type { RoleRouteAccess } from './role-paths'

/** What a confined role is refused with outside its routes. */
export type ConfinedRouteRefusal = typeof INVOICER_ROUTE_REFUSAL | typeof ATTESTER_ROUTE_REFUSAL

interface Confinement {
  home: string
  opensPage: (pathname: string) => boolean
  routeAccess: (method: string, pathname: string) => RoleRouteAccess | null
  refusal: ConfinedRouteRefusal
}

const INVOICER_CONFINEMENT: Confinement = {
  home: INVOICER_HOME,
  opensPage: isInvoicerPagePath,
  routeAccess: invoicerRouteAccess,
  refusal: INVOICER_ROUTE_REFUSAL,
}

const ATTESTER_CONFINEMENT: Confinement = {
  home: ATTESTER_HOME,
  opensPage: isAttesterPagePath,
  routeAccess: attesterRouteAccess,
  refusal: ATTESTER_ROUTE_REFUSAL,
}

/** What the role is confined to, or null for a role that is not. */
export function confinementOf(role: string | null | undefined): Confinement | null {
  if (isInvoicerRole(role)) return INVOICER_CONFINEMENT
  if (isAttesterRole(role)) return ATTESTER_CONFINEMENT
  return null
}

/** Does the role open only a list of pages and routes of its own? */
export function isConfinedRole(role: string | null | undefined): boolean {
  return confinementOf(role) !== null
}

/**
 * The roles that are not confined, by name: for a query that says whose
 * membership it takes, so that a role added later is not among them by default.
 */
export const UNCONFINED_ROLES = ['owner', 'admin', 'member', 'viewer'] as const satisfies readonly CompanyRole[]

/** May a member with this role open this dashboard page? Every role that is not confined may (the page's own checks still apply). */
export function roleOpensPage(role: string | null | undefined, pathname: string): boolean {
  return confinementOf(role)?.opensPage(pathname) ?? true
}

/**
 * Where a dashboard render sends a member with this role in the active
 * company: the role's home from a page it does not open, otherwise null (the
 * page renders). An empty or unknown path counts as outside, so a lost
 * pathname sends the person home, never further in.
 */
export function confinedPageRedirect(role: string | null | undefined, pathname: string): string | null {
  const confinement = confinementOf(role)
  return confinement && !confinement.opensPage(pathname) ? confinement.home : null
}
