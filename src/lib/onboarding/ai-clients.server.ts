import type { SupabaseClient } from '@supabase/supabase-js'
import { credentialActor, isAgentConnection, OAUTH_MCP_KEY_NAME } from '@/lib/auth/api-keys'
import { createLogger } from '@/lib/logger'
import { aiClientsBoundTo, aiConnection, firstTaskClient, NO_AI_CONNECTION, type AiClient, type AiConnection } from '@/lib/onboarding/ai-clients'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'

const log = createLogger('onboarding-ai-clients')

/**
 * Whether this user has an agent connected over MCP, and which of
 * Claude / ChatGPT / Grok it is when known (see AiConnection). Server-only
 * (lib/auth/api-keys reaches node:crypto); the pure readout and the client
 * list live in ai-clients.ts.
 *
 * The connection follows the person, not the company: the key's company_id
 * is whatever was active at sign-in (or null for a companyless signup), so
 * the lookup is by user. Revoked keys do not count, nor do a service
 * account's: they carry the sponsor's user id, but the account is a principal
 * of its own, not the sponsor's agent. Throws when a read fails, for the
 * caller that must tell "none connected" from "unknown".
 *
 * The second read is only for a person with keys of their own making and no
 * sign-in: everyone else is answered by the first.
 */
export async function readAiConnection(supabase: SupabaseClient, userId: string): Promise<AiConnection> {
  const keys = await fetchAllRows<LiveKey>(({ from, to }) =>
    supabase
      .from('api_keys')
      .select('id, name, client, created_at')
      .eq('user_id', userId)
      .is('service_account_id', null)
      .is('revoked_at', null)
      .order('id', { ascending: true })
      .range(from, to),
  )
  const signedIn = keys.filter((key) => isAgentConnection(credentialActor({ serviceAccount: null, client: key.client, apiKeyName: key.name })))
  if (signedIn.length > 0) return aiConnection(signedIn)
  if (keys.length > 0 && (await usedByMcpClient(supabase, userId, keys))) return { connected: true, clients: [] }
  return NO_AI_CONNECTION
}

interface LiveKey {
  id: string
  name: string
  client: string | null
  created_at: string
}

/**
 * Whether an MCP client has used any of these keys: what tells an agent
 * connected with an API key (the way for a client without OAuth, Settings'
 * own steps for "Annan klient") from a REST integration, whose calls write
 * neither event. last_used_at cannot: it moves for both. A client lists the
 * tools as soon as it is connected, so the agent counts before its first
 * call. The events are kept 180 days, so a key unused for longer reads as
 * not connected until its agent is back.
 *
 * Walks the person's own events through idx_event_log_user_type_created_company,
 * from the oldest of the keys on: no key has an event before it existed.
 */
async function usedByMcpClient(supabase: SupabaseClient, userId: string, keys: LiveKey[]): Promise<boolean> {
  const oldest = keys.reduce((first, key) => (Date.parse(key.created_at) < Date.parse(first) ? key.created_at : first), keys[0].created_at)
  const { data, error } = await readInSlices<{ sequence: number }>(keys.map((key) => key.id), (slice) =>
    supabase
      .from('event_log')
      .select('sequence')
      .eq('user_id', userId)
      .in('event_type', ['mcp.tools_list_called', 'mcp.tool_called'])
      .in('data->>actorId', slice)
      .gte('created_at', oldest)
      .limit(1),
  )
  if (error) throw new Error(`Connected AI clients read failed: ${error.message}`)
  return data.length > 0
}

/** The verified clients only, for surfaces that hand work to a named client. Throws like readAiConnection. */
export async function readConnectedAiClients(supabase: SupabaseClient, userId: string): Promise<AiClient[]> {
  return (await readAiConnection(supabase, userId)).clients
}

/**
 * The connection where the readout only decorates a page or a button: a
 * failed read answers no connection rather than throwing, and is logged so a
 * degraded api_keys read stays visible to monitoring.
 */
export async function loadAiConnection(supabase: SupabaseClient, userId: string): Promise<AiConnection> {
  try {
    return await readAiConnection(supabase, userId)
  } catch (error) {
    log.warn('connected AI clients read failed, answering none', { userId, error })
    return NO_AI_CONNECTION
  }
}

/**
 * The verified clients whose connection starts in `companyId` when a hand-off
 * names no company (aiClientsBoundTo), for a button that opens a chat with a
 * prompt that cannot name one. Never throws: a failed read answers none, so
 * the button is not offered, and is logged.
 */
export async function loadAiClientsBoundTo(supabase: SupabaseClient, userId: string, companyId: string): Promise<AiClient[]> {
  try {
    const { data, error } = await supabase
      .from('api_keys')
      .select('client, company_id')
      .eq('user_id', userId)
      .eq('name', OAUTH_MCP_KEY_NAME)
      .is('revoked_at', null)
    if (error) throw new Error(error.message)
    return aiClientsBoundTo((data ?? []) as { client: string | null; company_id: string | null }[], companyId)
  } catch (error) {
    log.warn('connected AI clients of a company read failed, answering none', { userId, companyId, error })
    return []
  }
}

/** The verified clients from loadAiConnection, for handoff buttons. Never throws. */
export async function loadConnectedAiClients(supabase: SupabaseClient, userId: string): Promise<AiClient[]> {
  return (await loadAiConnection(supabase, userId)).clients
}

/**
 * Whether any agent of this person has had a working tool call: the fact
 * `connected` does not answer. A live key only proves the sign-in, and a
 * connector lists its tools by itself in every new chat, so last_used_at
 * moves for a person who never asked it anything. mcp.tool_called is the
 * first row that means work (kept 180 days, so someone idle longer than that
 * reads as not yet worked and gets the same harmless offer). The read walks
 * this person's tool calls through idx_event_log_user_type_created_company
 * (migration 20261130221300). A failed read
 * answers true: this only decides whether to offer a prompt, and a broken
 * read must not start asking people who already work.
 */
export async function hasAgentWorked(supabase: SupabaseClient, userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('event_log')
    .select('sequence')
    .eq('user_id', userId)
    .eq('event_type', 'mcp.tool_called')
    .eq('data->>actorType', 'api_key')
    .eq('data->>success', 'true')
    .eq('data->>isError', 'false')
    .limit(1)
  if (error) {
    log.warn('agent work read failed, offering no first task', { userId, error })
    return true
  }
  return (data ?? []).length > 0
}

/** The client Hem asks for a first task (firstTaskClient); reads nothing without a client to name. */
export async function readFirstTaskClient(
  supabase: SupabaseClient,
  userId: string,
  connection: AiConnection,
): Promise<AiClient | null> {
  if (connection.clients.length === 0) return null
  return firstTaskClient(connection, await hasAgentWorked(supabase, userId))
}
