import { NAV_V3_AREAS, areaItems, type NavV3Item } from '@/components/dashboard/nav-v3'
import { roleAllowsApiOperation, roleAllowsScope } from '@/lib/auth/invoicer-role'
import { scopeSatisfied, type ApiKeyScope } from '@/lib/auth/scope-catalog'
import { passesNavGates, type NavGateContext } from './nav-gates'

/**
 * The phone app's tiles: which of the app's screens a person sees in one
 * company. Served by GET /api/v1/app-manifest.
 *
 * A tile opens where two things hold:
 *   - the web menu shows the row the screen corresponds to, for this person
 *     (passesNavGates with the caller's role: the company's modules and
 *     packages, its rollouts, its legal form and the invoicing-only role's
 *     pages), so the app and the web hide a surface for the same reason;
 *   - the calling key and the membership may use the v1 endpoint the screen
 *     is built on: the key holds the endpoint's scope, the role reaches that
 *     scope and operation (lib/auth/invoicer-role.ts), and for a write the
 *     company is open to writes for this key (viewer and read-only access
 *     refuse, as the v1 company gate does) and the key is live (a test key
 *     turns every write into a dry run).
 *
 * The app ships every screen in its binary; the manifest only says which ones
 * to show. A tile id the app does not know is ignored by it, so a newer
 * server can add tiles without breaking an older app.
 */

/** Bumped when a tile's fields change shape; adding a tile does not bump it. */
export const MOBILE_TILES_VERSION = 1

/** The oldest app version the server still serves: an older app asks the person to update. */
export const MIN_APP_VERSION = '1.0.0'

/**
 * A v1 endpoint a screen is built on: its operation id, method and scope as
 * registered (a test holds these equal to the registry), and whether it writes.
 */
interface ScreenDoor {
  operation: string
  method: 'GET' | 'POST'
  scope: ApiKeyScope
  write: boolean
}

export const MOBILE_SCREEN_DOORS = {
  inboxDeliver: { operation: 'inbox-items.deliver', method: 'POST', scope: 'documents:write', write: true },
  inboxList: { operation: 'inbox-items.list', method: 'GET', scope: 'documents:read', write: false },
  invoicesList: { operation: 'invoices.list', method: 'GET', scope: 'invoices:read', write: false },
  invoicesCreate: { operation: 'invoices.create', method: 'POST', scope: 'invoices:draft', write: true },
  invoicesSend: { operation: 'invoices.send', method: 'POST', scope: 'invoices:write', write: true },
} as const satisfies Record<string, ScreenDoor>

/**
 * The web menu rows each tile follows. The company's inbox is one of two
 * rows (the new Inkorg page inside its rollout, the Underlag workspace
 * outside it); the tile opens where either shows. A test holds every href
 * to a row of NAV_V3_AREAS, so renaming a row fails there instead of hiding
 * the tile.
 */
export const MOBILE_TILE_MENU_ROWS = {
  capture: ['/inkorg', '/e/general/invoice-inbox'],
  inbox: ['/inkorg', '/e/general/invoice-inbox'],
  invoices: ['/invoices'],
} as const

export type MobileTile =
  | { id: 'capture' }
  | { id: 'inbox' }
  | { id: 'invoices'; can_create: boolean; can_send: boolean }

export type MobileTileId = MobileTile['id']

export interface MobileTileInputs {
  /** The company's menu gates, as the dashboard resolves them (loadNavGateContext). */
  nav: NavGateContext
  /** The caller's membership role in the company. */
  role: string
  /** The scopes the calling key holds. */
  keyScopes: readonly ApiKeyScope[]
  /**
   * Why a write is refused for this key in this company, or null when writes
   * may proceed: companyWriteRefusal in lib/api/v1/with-api-v1.ts.
   */
  writeRefusal: string | null
  /** The calling key is a test key: every write becomes a dry run. */
  testKey: boolean
}

const MENU_ROWS: readonly NavV3Item[] = NAV_V3_AREAS.flatMap(areaItems)

/** The menu rows with these hrefs; empty for an href with no row (a test refuses that). */
export function menuRowsFor(hrefs: readonly string[]): NavV3Item[] {
  return MENU_ROWS.filter((row) => hrefs.includes(row.href))
}

function menuShows(tile: keyof typeof MOBILE_TILE_MENU_ROWS, inputs: MobileTileInputs): boolean {
  const ctx: NavGateContext = { ...inputs.nav, role: inputs.role }
  return menuRowsFor(MOBILE_TILE_MENU_ROWS[tile]).some((row) => passesNavGates(row, ctx))
}

function mayUse(door: ScreenDoor, inputs: MobileTileInputs): boolean {
  if (!scopeSatisfied(inputs.keyScopes, door.scope)) return false
  if (!roleAllowsScope(inputs.role, door.scope)) return false
  if (!roleAllowsApiOperation(inputs.role, door.operation)) return false
  if (door.write && (inputs.writeRefusal !== null || inputs.testKey)) return false
  return true
}

/** The tiles the app shows this person in this company, in the app's home order. */
export function mobileTilesFor(inputs: MobileTileInputs): MobileTile[] {
  const tiles: MobileTile[] = []
  const doors = MOBILE_SCREEN_DOORS
  if (menuShows('capture', inputs) && mayUse(doors.inboxDeliver, inputs)) {
    tiles.push({ id: 'capture' })
  }
  if (menuShows('inbox', inputs) && mayUse(doors.inboxList, inputs)) {
    tiles.push({ id: 'inbox' })
  }
  if (menuShows('invoices', inputs) && mayUse(doors.invoicesList, inputs)) {
    tiles.push({
      id: 'invoices',
      can_create: mayUse(doors.invoicesCreate, inputs),
      can_send: mayUse(doors.invoicesSend, inputs),
    })
  }
  return tiles
}
