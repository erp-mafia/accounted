/**
 * A supabase-js client in a person's own session, over the stack's PostgREST:
 * the authenticated role, with row level security, as the web app reads. A
 * suite that uses it runs installClaimsAuthUid (./claims-auth-uid.ts) first,
 * so auth.uid() names the person. For the service role, see ./client.ts.
 */
import { createHmac } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { withCompanyHeader } from '@/lib/supabase/company-pin'
import { TOOL_PG_JWT_SECRET, TOOL_PG_REST_URL } from './client'

/** Realtime is never used here; Node 20 has no WebSocket to resolve (see ./client.ts). */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('tool-pg: realtime is not used by these tests')
  }
}

function signUserJwt(userId: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: userId, role: 'authenticated', exp: 4102444800 })}`
  return `${body}.${createHmac('sha256', TOOL_PG_JWT_SECRET).update(body).digest('base64url')}`
}

/** The person's own session, with the fetch createClient({ actsInCompany }) gives it. */
export function sessionClient(userId: string, actsInCompany?: string): SupabaseClient {
  const token = signUserJwt(userId)
  // A bare PostgREST serves at the root, not under /rest/v1 (see ./client.ts).
  const toBarePostgrest: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return fetch(url.replace('/rest/v1/', '/'), init)
  }
  return createClient(TOOL_PG_REST_URL, token, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: UnusedRealtimeTransport as never },
    global: { fetch: actsInCompany ? withCompanyHeader(actsInCompany, toBarePostgrest) : toBarePostgrest },
  })
}
