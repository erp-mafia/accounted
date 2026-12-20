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
import { deriveMandate, type AgentKeyKind } from '@/lib/permissions/mandate'

/** Whether a byrå role manages the team, and so sees Åtkomst: owners and admins. */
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
