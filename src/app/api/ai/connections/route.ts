import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { loadAiConnection } from '@/lib/onboarding/ai-clients.server'

/**
 * GET /api/ai/connections
 *
 * `data` is the verified clients (Claude, ChatGPT, Grok) work can be handed
 * to. `agentConnected` answers "is an agent connected", whatever its client,
 * so one that names no client (a key older than the client column, Cursor, a
 * localhost bridge, an agent on an API key) reads as connected with an empty
 * `data` (see AiConnection).
 */
export const GET = withRouteContext('ai.connections.list', async (_request, { supabase, user }) => {
  const connection = await loadAiConnection(supabase, user.id)
  return NextResponse.json(
    { data: connection.clients, agentConnected: connection.connected },
    { headers: { 'Cache-Control': 'private, no-store' } },
  )
})
