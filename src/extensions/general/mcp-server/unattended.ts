import { getRedis } from '@/lib/auth/rate-limit-http'
import { isSelfHosted } from '@/lib/env/public-flags'
import { EMAIL_SUMMARY_TOOL_NAME } from './email-summary-tool'
import { codedRefusal } from '@/lib/errors/refusal'

/**
 * Unattended MCP runs: a scheduled routine calls get_task with
 * `unattended: true`, and from then on it may read and stage but never
 * approve or commit (it may mail its summary: UNATTENDED_WRITES). The routine's text says so too, but text can be
 * overridden by whatever the AI reads next (a skill, a document), so the
 * server enforces it.
 *
 * The mark goes on the run's Mcp-Session-Id (six hours) and on its whole API
 * key (an hour): fail closed, at the price that approvals through that key
 * wait for Accounted's own UI meanwhile. The key is marked even when there is
 * a session: the server assigns session ids at initialize, and a client that
 * reconnects mid-run starts a new one, which a session-only mark would not
 * follow. A mark that cannot be read counts as set (server.ts). The session
 * header is not trusted for authorization and is not used for it: a mark
 * only ever takes rights away.
 *
 * Marks live in Upstash, shared by every server instance. Memory is only a
 * fallback where one process serves everything (self-hosted, and tests): on
 * a hosted deployment a mark in one instance's memory would not hold back a
 * call routed to another, so there an unattended run without Upstash is
 * refused instead (markUnattended throws, and the dispatcher refuses the run).
 */
/**
 * The direct writes a run without anyone present may still make. Only a tool
 * that changes nothing in Accounted and reaches nobody but the connection's
 * own user belongs here: what the run read cannot turn such a call against
 * the books or aim it at somebody else.
 */
const UNATTENDED_WRITES: ReadonlySet<string> = new Set([EMAIL_SUMMARY_TOOL_NAME])

export function allowedUnattended(toolName: string): boolean {
  return UNATTENDED_WRITES.has(toolName)
}

export const SESSION_TTL_SECONDS = 6 * 60 * 60
export const KEY_TTL_SECONDS = 60 * 60
const PREFIX = 'mcp:unattended:'
const memory = new Map<string, number>()

export type UnattendedScope = `session:${string}` | `key:${string}`

/** Where an unattended get_task puts its marks: the session when there is one, and the key. */
export function unattendedMarks(sessionId: string | null | undefined, keyId: string | null | undefined): { scope: UnattendedScope; ttl: number }[] {
  return [
    ...(sessionId ? [{ scope: `session:${sessionId}` as const, ttl: SESSION_TTL_SECONDS }] : []),
    ...(keyId ? [{ scope: `key:${keyId}` as const, ttl: KEY_TTL_SECONDS }] : []),
  ]
}

/** Every mark that can hold a call back: its session's and its key's. */
export function unattendedScopes(sessionId: string | null | undefined, keyId: string | null | undefined): UnattendedScope[] {
  return [
    ...(sessionId ? [`session:${sessionId}` as const] : []),
    ...(keyId ? [`key:${keyId}` as const] : []),
  ]
}

/** Whether a mark kept in this process's memory is enough: one process serves every call. */
function memoryIsShared(): boolean {
  return isSelfHosted() || process.env.NODE_ENV === 'test'
}

export async function markUnattended(scope: UnattendedScope, ttlSeconds: number): Promise<void> {
  const redis = getRedis()
  if (redis) {
    await redis.set(`${PREFIX}${scope}`, '1', { ex: ttlSeconds })
    return
  }
  if (!memoryIsShared()) throw codedRefusal('INTERNAL_ERROR', 'No shared store for unattended marks (Upstash is not configured)')
  memory.set(scope, Date.now() + ttlSeconds * 1000)
}

export async function isAnyUnattended(scopes: UnattendedScope[]): Promise<boolean> {
  if (scopes.length === 0) return false
  const redis = getRedis()
  if (redis) {
    const values = await redis.mget<(string | null)[]>(...scopes.map((s) => `${PREFIX}${s}`))
    return values.some((v) => v !== null)
  }
  const now = Date.now()
  return scopes.some((scope) => {
    const until = memory.get(scope)
    if (until === undefined) return false
    if (until < now) {
      memory.delete(scope)
      return false
    }
    return true
  })
}

/** Tests only. */
export function resetUnattendedForTests(): void {
  memory.clear()
}
