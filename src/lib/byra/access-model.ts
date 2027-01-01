/**
 * The readings behind the byrå's Åtkomst: what a connection may do at a
 * client, said in the permission model's words. Pure and client-safe: the
 * page reads it on the server and the drawer lists the same permissions.
 *
 * What a connection may do comes from its key as it is today, through the
 * one derivation the permission shadow already runs on every agent call
 * (lib/permissions/mandate.ts deriveMandate), and is shown the way a person
 * reads it:
 *   - a read permission (Läsa bokföring, Se löner): Ja or Nej;
 *   - every other permission an agent may hold: Gör själv (it commits, or
 *     approves what it staged), Föreslår (it stages for a person to approve)
 *     or Nej. Only the key's write scopes count here: a read scope alone
 *     never lets a connection propose anything.
 * The permissions no agent may ever hold (members, settings, autonomy) are
 * not listed: no key can be given them.
 */
import { API_KEY_SCOPES, DEFAULT_SCOPES, scopeKind, type ApiKeyScope } from '@/lib/auth/scope-catalog'
import type { Permission } from '@/lib/permissions/catalog'
import type { LimitLevels } from '@/lib/permissions/connection-limits'
import { deriveMandate, type AgentKeyKind } from '@/lib/permissions/mandate'

/**
 * Owner or admin. Asked with ByraMembership.role: whether the person runs the
 * byrå, and so sees Åtkomst (an admin limited to chosen clients is a member
 * there). Asked with teamRole: whether they may bring in a client, limited or not.
 */
export function managesByra(role: 'owner' | 'admin' | 'member'): boolean {
  return role === 'owner' || role === 'admin'
}

/** The permissions a connection is shown with, in the order the drawer lists them. */
export const CONNECTION_PERMISSIONS = [
  'bookkeeping.read',
  'bookkeeping.write',
  'invoicing',
  'payments.prepare',
  'payroll.read',
  'payroll.write',
  'tax.prepare',
  'periods',
] as const satisfies readonly Permission[]
export type ConnectionPermission = (typeof CONNECTION_PERMISSIONS)[number]

/** The permissions that only read: Ja or Nej. */
const READ_PERMISSIONS: ReadonlySet<ConnectionPermission> = new Set(['bookkeeping.read', 'payroll.read'])

export type PermissionState = 'no' | 'yes' | 'propose' | 'self'

/** What the connection may do overall, for the list's one column. */
export type ConnectionReach = 'self' | 'propose' | 'read' | 'none'

/** The key's scopes as validateApiKey reads them: no scopes recorded is the read-only default. */
export function effectiveScopes(scopes: readonly string[] | null | undefined): ApiKeyScope[] {
  if (!scopes) return DEFAULT_SCOPES
  return scopes.filter((scope): scope is ApiKeyScope => scope in API_KEY_SCOPES)
}

/**
 * Each permission's state for a key. `companyAccess` is 'read' when the key
 * was given read-only access at every client it reaches.
 */
export function connectionPermissionStates(key: {
  kind: AgentKeyKind
  scopes: readonly string[] | null | undefined
  companyAccess?: 'read' | 'write'
}): Record<ConnectionPermission, PermissionState> {
  const scopes = effectiveScopes(key.scopes)
  const all = deriveMandate({ kind: key.kind, scopes, companyAccess: key.companyAccess })
  const writes = deriveMandate({ kind: key.kind, scopes: scopes.filter((scope) => scopeKind(scope) === 'write'), companyAccess: key.companyAccess })
  const states = {} as Record<ConnectionPermission, PermissionState>
  for (const permission of CONNECTION_PERMISSIONS) {
    if (READ_PERMISSIONS.has(permission)) {
      const level = all.levels[permission] ?? 'never'
      states[permission] = level === 'never' ? 'no' : 'yes'
      continue
    }
    const level = writes.levels[permission] ?? 'never'
    states[permission] = level === 'self' ? 'self' : level === 'propose' ? 'propose' : 'no'
  }
  return states
}

/** The most a connection may do: Gör själv anywhere, else Föreslår anywhere, else whether it reads. */
export function connectionReach(states: Record<ConnectionPermission, PermissionState>): ConnectionReach {
  const values = Object.values(states)
  if (values.includes('self')) return 'self'
  if (values.includes('propose')) return 'propose'
  if (values.includes('yes')) return 'read'
  return 'none'
}

/**
 * Whether the key is read-only everywhere it reaches: every client of its
 * reach is on its company list with read access. No list is write access.
 */
export function readOnlyEverywhere(reach: readonly string[], access: ReadonlyMap<string, 'read' | 'write'> | null): boolean {
  if (!access || reach.length === 0) return false
  return reach.every((companyId) => access.get(companyId.toLowerCase()) === 'read')
}

// ── What the byrå limits (connection_limits) ──────────────────────────

/**
 * The permissions a byrå can limit for a connection. Reading the books is not
 * one: a connection that may not read them can do nothing, which is a pause.
 */
export const LIMITABLE_PERMISSIONS = [
  'bookkeeping.write',
  'invoicing',
  'payments.prepare',
  'payroll.read',
  'payroll.write',
  'tax.prepare',
  'periods',
] as const satisfies readonly ConnectionPermission[]
export type LimitablePermission = (typeof LIMITABLE_PERMISSIONS)[number]

/** What applies at one place: every client, or the one client an exception names. */
export interface ConnectionLimit {
  paused: boolean
  levels: LimitLevels
}

export interface ConnectionLimitSet extends ConnectionLimit {
  /** Clients with levels of their own, which replace the ones above there, or a pause of their own. */
  exceptions: Array<ConnectionLimit & { companyId: string }>
}

export const NO_LIMITS: ConnectionLimitSet = { paused: false, levels: {}, exceptions: [] }

const STATE_RANK: Readonly<Record<PermissionState, number>> = { no: 0, propose: 1, yes: 2, self: 2 }

/** A permission's state under a limit: never above what the key itself gives. */
export function limitedState(granted: PermissionState, level: LimitLevels[ConnectionPermission]): PermissionState {
  if (level === 'never') return 'no'
  if (level === 'propose' && granted === 'self') return 'propose'
  return granted
}

/** Every permission's state under a limit. A pause leaves nothing. */
export function limitedStates(granted: Record<ConnectionPermission, PermissionState>, limit: ConnectionLimit): Record<ConnectionPermission, PermissionState> {
  return Object.fromEntries(
    CONNECTION_PERMISSIONS.map((permission) => [permission, limit.paused ? 'no' : limitedState(granted[permission], limit.levels[permission])]),
  ) as Record<ConnectionPermission, PermissionState>
}

/** The states a permission can be set to, lowest first. One above what the key gives is shown, and cannot be chosen. */
export function stateChoices(permission: LimitablePermission): PermissionState[] {
  return READ_PERMISSIONS.has(permission) ? ['no', 'yes'] : ['no', 'propose', 'self']
}

export function withinGrant(granted: PermissionState, state: PermissionState): boolean {
  return STATE_RANK[state] <= STATE_RANK[granted]
}

/** The levels after a permission is set to `state`: what the key gives anyway needs no limit, so it follows the key if the key changes. */
export function levelsWith(levels: LimitLevels, permission: LimitablePermission, granted: PermissionState, state: PermissionState): LimitLevels {
  const { [permission]: _replaced, ...rest } = levels
  if (STATE_RANK[state] >= STATE_RANK[granted]) return rest
  return { ...rest, [permission]: state === 'no' ? 'never' : 'propose' }
}

/**
 * The limit that applies at a client: its own levels, else those for every
 * client. A pause for every client holds at each of them.
 */
export function limitAtClient(set: ConnectionLimitSet, companyId: string): ConnectionLimit {
  const own = set.exceptions.find((exception) => exception.companyId === companyId)
  return { paused: set.paused || own?.paused === true, levels: (own ?? set).levels }
}

/**
 * A client's own limit after its pause is switched. Lifted, a client that was
 * only paused goes back to what applies at every client, never to no limit.
 */
export function withClientPause(set: ConnectionLimitSet, companyId: string, paused: boolean): ConnectionLimit {
  const own = set.exceptions.find((exception) => exception.companyId === companyId)
  const onlyPaused = own?.paused === true && Object.keys(own.levels).length === 0
  return { paused, levels: own && !onlyPaused ? own.levels : set.levels }
}

/** What a line on the Åtkomst list says about a connection beside its name. */
export interface AlikeConnection {
  actorType: string
  reach: ConnectionReach
  companyIds: readonly string[]
  paused: boolean
  test: boolean
  personName: string | null
}

/**
 * The Åtkomst list's connections, the ones that read alike as one entry: the
 * same name, kind, reach and clients, and the same exception (paused, test,
 * whose key) if any. A person who signs in to the same AI app several times
 * leaves one connection per sign-in, and the list would say the same line
 * again for each. Groups keep the order of their first connection; a group
 * of one is the connection itself.
 */
export function groupAlikeConnections<T extends AlikeConnection>(connections: readonly T[], nameOf: (connection: T) => string): T[][] {
  const groups = new Map<string, T[]>()
  for (const connection of connections) {
    const key = [
      nameOf(connection),
      connection.actorType,
      connection.reach,
      [...connection.companyIds].sort().join(','),
      connection.paused,
      connection.test,
      connection.personName ?? '',
    ].join('\u0000')
    const group = groups.get(key)
    if (group) group.push(connection)
    else groups.set(key, [connection])
  }
  return [...groups.values()]
}
