import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testRoutes } from '@/tests/helpers'

/**
 * The proxy does not run on the MCP endpoint (PROXY_MATCHER_EXCLUSIONS in
 * lib/security/csp.ts), so the endpoint refuses a miswired deployment itself.
 * Without it such a deployment would look the API key up in the wrong database
 * and answer 401 invalid_token, and the client would throw a working key away.
 */

const PRODUCTION_URL = 'https://pwxtzglxptnnvjrpixpg.supabase.co'
const OTHER_URL = 'https://abcdefgh.supabase.co'

const handleMcpRequest = vi.hoisted(() => vi.fn())
vi.mock('../server', () => ({ handleMcpRequest, tools: [] }))

import { mcpServerExtension } from '../index'

/** A call to `host`, which only the Host header names: behind a platform the URL can name another. */
function post(host: string): Promise<Response> {
  const route = testRoutes(mcpServerExtension).find((r) => r.method === 'POST' && r.path === '/mcp')!
  return route.handler(
    new Request('http://localhost:3000/api/extensions/ext/mcp-server/mcp', {
      method: 'POST',
      headers: { host, 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
  )
}

describe('the MCP endpoint on a miswired deployment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', PRODUCTION_URL)
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
    vi.stubEnv('PRODUCTION_CUSTOM_DOMAIN_HOSTS', undefined)
    vi.stubEnv('VERCEL_PROJECT_ID', undefined)
    handleMcpRequest.mockImplementation(async () => new Response('handled'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it.each([
    ['without a backend address', 'localhost:3000', undefined],
    ['on a customer host with another backend', 'byran.accounted.se', OTHER_URL],
    ['on a customer host with a port and another backend', 'byran.accounted.se:443', OTHER_URL],
  ])('answers an empty 503 %s, before the key is looked up', async (_case, host, url) => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url)
    const response = await post(host)
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe('')
    expect(handleMcpRequest).not.toHaveBeenCalled()
  })

  it.each([
    ['a customer host on the production backend', 'byran.accounted.se', PRODUCTION_URL],
    ['a self-hosted deployment on its own backend', 'bokforing.example.com', OTHER_URL],
  ])('handles the call on %s', async (_case, host, url) => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url)
    expect(await (await post(host)).text()).toBe('handled')
  })
})
