/**
 * The attest-only company role: `attester`, shown as "Attestant".
 *
 * Someone who approves the company's supplier invoices and must see nothing
 * else: a manager asked to attest was a viewer at the least, and a viewer
 * reads payroll, the salary vouchers in the ledger and each net salary in the
 * bank feed. Built as the invoicing role is (invoicer-role.ts): it starts
 * from nothing, and is given back one page.
 *
 * The enforcement, layer by layer:
 *   - Database (20270101145710_attester_company_role): every membership check
 *     leaves the role out. Its own session reads the company row and its own
 *     membership, no table of the company's (supplier invoices included), and
 *     writes nothing.
 *   - Web routes (withRouteContext): a route outside ATTESTER_ROUTES is
 *     refused with 403. Those two, and the page they belong to, answer for the
 *     invoices that wait for the signed-in person's attest right now
 *     (lib/supplier-invoices/attest-queue.ts), and for no other.
 *   - Pages (dashboard layout and redirectInvoicerOffPage): a page outside
 *     ATTESTER_PAGES redirects to ATTESTER_HOME, and the menu shows only
 *     those pages.
 *   - API keys, MCP, the assistant and the extensions: nothing. No scope is
 *     the role's (roleAllowsScope), so a key of the person's reaches nothing
 *     in the company.
 *
 * Which invoices wait for the person, up to what amount and in which step is
 * the company's attest policy, as for every other attester (isAttestRole).
 *
 * Pure data, no server imports: the menu bundles it.
 * __tests__/attester-role.test.ts pins both lists, so a route or page joins
 * only through a reviewed edit of that test.
 */
import type { CompanyRole } from '@/types'
import { pageMatcher, routeMatcher, type RoleRouteAccess } from './role-paths'

export const ATTESTER_ROLE = 'attester' satisfies CompanyRole

export function isAttesterRole(role: string | null | undefined): boolean {
  return role === ATTESTER_ROLE
}

/**
 * Every dashboard API route an attester may call, `[id]` for a uuid segment.
 * `session`: the handler is handed the person's own session, which reads
 * nothing, and names the company and the person to the attest queue, which
 * reads as the service role as the attest mail's links do.
 */
export const ATTESTER_ROUTES: Readonly<Record<string, RoleRouteAccess>> = {
  // Attestera or Avvisa, invoice by invoice, for what waits for the person.
  'POST /api/supplier-invoices/attest-queue/decisions': 'session',
  // The supplier's document of one of those invoices.
  'GET /api/supplier-invoices/attest-queue/document/[id]': 'session',
}

/** What a door answers an attester outside the role's routes. */
export const ATTESTER_ROUTE_REFUSAL = {
  code: 'ATTESTER_ROUTE_NOT_ALLOWED',
  messageSv: 'Rollen Attestant når bara leverantörsfakturorna som väntar på din attest.',
  messageEn: 'The Approver role reaches only the supplier invoices that wait for your approval.',
} as const

/** What a key or an agent of an attester's is told at every door (ROLE_SCOPE_LIMITED): no scope is the role's. */
export const ATTESTER_SCOPE_REFUSAL =
  'This company membership has the Approver role: it approves supplier invoices in the app and reaches nothing through an API key or an agent. Ask a company owner or admin to change the role.'

/** Where an attester lands, and where a page outside ATTESTER_PAGES sends them. */
export const ATTESTER_HOME = '/att-attestera'

/** Every dashboard page an attester may open. */
export const ATTESTER_PAGES: readonly string[] = [ATTESTER_HOME, '/settings/account']

/** How an attester may reach this request, or null when the route is outside the allowlist. */
export const attesterRouteAccess = routeMatcher(ATTESTER_ROUTES)

/** May an attester open this dashboard page? */
export const isAttesterPagePath = pageMatcher(ATTESTER_PAGES)
