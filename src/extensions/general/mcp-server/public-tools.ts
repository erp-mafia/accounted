import { requestClientIp, truncateIp } from '@/lib/api/ip'

/**
 * Tools an MCP client may call BEFORE the user has connected an account
 * (lazy authentication, issue #1814 PR 2).
 *
 * The server accepts anonymous initialize / tools/list / prompts+resources
 * listing and calls to these tools. Every other tools/call answers with a
 * transport-level 401 + WWW-Authenticate, which the client turns into its
 * Connect prompt (Claude's inline Connect card, Claude Code's /mcp login,
 * Codex's `codex mcp login`) and then retries with a token.
 *
 * Membership rules: a public tool must (1) read no tenant data, (2) need no
 * scope (it is absent from TOOL_SCOPE_MAP), and (3) be company-independent.
 * Documentation and discovery only; anything that touches a company stays
 * behind the challenge so the account is created first.
 */
export const PUBLIC_TOOLS: ReadonlySet<string> = new Set([
  'gnubok_search_tools',
  'gnubok_list_skills',
  'gnubok_load_skill',
])

export function isPublicTool(canonicalToolName: string): boolean {
  return PUBLIC_TOOLS.has(canonicalToolName)
}

/**
 * Anonymous calls have no API key to meter on, so they are limited per
 * truncated client IP. Generous for a human exploring the catalog, tight
 * enough that the documentation tools cannot be farmed. Enforced by
 * checkRateLimit (Upstash), which no-ops on deployments without Redis.
 */
export const ANONYMOUS_RATE_LIMIT = {
  maxRequests: 60,
  windowMs: 60 * 1000,
} as const

export function anonymousRateLimitIdentifier(request: Request): string {
  return truncateIp(requestClientIp(request)) ?? 'unknown'
}

/**
 * JSON-RPC methods that carry no tenant data and are needed for a client to
 * connect and orient itself before authentication.
 */
export const ANONYMOUS_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'server/discover',
  'ping',
  'notifications/initialized',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  // The skills extension's catalog: the same company-independent skills
  // resources/list names and gnubok_load_skill serves without a token.
  'skills/list',
  'skills/get',
])

/**
 * Whether an authenticated request is left out of its key's per-minute limit
 * (validateApiKey with count: false): the methods above, which a client may
 * send without a token at all (the handshake, ping and the catalog), and
 * notifications. Every reconnect sends them, so counted like tool calls they
 * used up an agent's minute before it did any work. tools/call and every
 * other method count as before.
 */
export function isUncountedMcpMethod(method: unknown): boolean {
  if (typeof method !== 'string') return false
  return ANONYMOUS_METHODS.has(method) || method.startsWith('notifications/')
}

/**
 * The ceiling on those uncounted requests, per key: ten times the default
 * per-key limit (api_keys.rate_limit_rpm, 100), so a client that reconnects
 * in a loop is still stopped. Enforced by checkRateLimit (Upstash), which
 * no-ops on deployments without Redis. Counted in steps: most MCP requests are
 * of this kind and a key sends a handful a minute, so asking Redis each time
 * cost every handshake a round trip and stopped nobody.
 */
export const UNCOUNTED_RATE_LIMIT = {
  maxRequests: 1000,
  windowMs: 60 * 1000,
  step: 20,
} as const
