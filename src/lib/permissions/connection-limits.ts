/**
 * What a byrå lets a connection do at its clients (connection_limits,
 * migration 20261220194217), as the doors read it.
 *
 * A limit only narrows. It names a permission (./catalog.ts) and a level:
 * `never`, or `propose` where a person approves what the connection stages.
 * decide() (./decide.ts) gives the answer at a door, asked with the limited
 * levels alone: a permission without a limit counts as `self`, so a connection
 * without limits, and a door whose permission has none, is never refused
 * here. What the key's scopes and its person's role allow is decided where it
 * always was; this runs beside it.
 *
 * A pause is not read here: a paused company leaves the key's reach when the
 * key is validated (lib/auth/api-keys.ts), so every door refuses it.
 *
 * Pure: no I/O.
 */
import { PERMISSIONS, type Permission } from './catalog'
import { decide } from './decide'
import { isOutsideDoor, type DoorRule } from './doors'

export type LimitLevel = 'never' | 'propose'
export type LimitLevels = Partial<Record<Permission, LimitLevel>>

/** A key's limits by company id (lower case). */
export type ConnectionLimits = ReadonlyMap<string, LimitLevels>

/** Why a limit refuses a call. */
export type LimitRefusal =
  /** The byrå switched the permission off here. */
  | 'CONNECTION_LIMIT_NEVER'
  /** The connection may only propose here, and this call would act at once. */
  | 'CONNECTION_LIMIT_PROPOSE'

const EVERY_PERMISSION: ReadonlySet<Permission> = new Set(PERMISSIONS)

/** A stored levels object, read strictly: null when anything in it is not a known permission at a known level. */
export function parseLimitLevels(value: unknown): LimitLevels | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const levels: LimitLevels = {}
  for (const [permission, level] of Object.entries(value)) {
    if (!EVERY_PERMISSION.has(permission as Permission)) return null
    if (level !== 'never' && level !== 'propose') return null
    levels[permission as Permission] = level
  }
  return levels
}

/** The limits a connection acts under in this company; null when it has none there. */
export function limitsAt(limits: ConnectionLimits | null | undefined, companyId: string): LimitLevels | null {
  const levels = limits?.get(companyId.toLowerCase())
  return levels && Object.keys(levels).length > 0 ? levels : null
}

/**
 * Whether a limit refuses the call, null when it may go on.
 *   staged   the call hands its write to a person (a staging tool, ?stage=true)
 *            or writes nothing (a dry run)
 *   approve  the call commits a staged operation of the door's kind
 * A door no company permission governs, and an unclassified one, is refused
 * by the checks that know it, never by a limit.
 */
export function limitRefusal(
  levels: LimitLevels | null,
  door: DoorRule | null | undefined,
  call: { staged?: boolean; action?: 'call' | 'approve' } = {},
): LimitRefusal | null {
  if (!levels || !door || isOutsideDoor(door)) return null
  const asked = door.orPermission ? [door.permission, door.orPermission] : [door.permission]
  const { outcome, reason } = decide({
    principal: {
      kind: 'agent',
      sponsorPermissions: EVERY_PERMISSION,
      levels: Object.fromEntries(asked.map((permission) => [permission, levels[permission] ?? 'self'])),
      highRiskToo: Object.fromEntries(asked.map((permission) => [permission, true])),
    },
    door,
    action: call.action ?? 'call',
  })
  if (reason === 'MANDATE_NEVER') return 'CONNECTION_LIMIT_NEVER'
  // Members, settings and autonomy are no agent's to hold; today's checks answer them.
  if (reason === 'AGENT_NEVER_HOLDS' || outcome === 'allow') return null
  if (outcome === 'stage') return call.staged ? null : 'CONNECTION_LIMIT_PROPOSE'
  return 'CONNECTION_LIMIT_PROPOSE'
}
