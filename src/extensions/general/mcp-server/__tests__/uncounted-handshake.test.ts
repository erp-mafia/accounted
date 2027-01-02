import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createTableMockSupabase } from '@/tests/helpers'

// Every reconnect sends initialize, tools/list and the rest of the protocol
// handshake. Counted like tool calls against the key's per-minute limit, they
// left agents rate limited during ordinary work. They are authenticated as
// before but validated with count: false; tools/call is counted at the same
// limit, and the uncounted requests meet a per-key ceiling of their own.

const mocks = vi.hoisted(() => ({
  validateApiKey: vi.fn(),
  checkRateLimit: vi.fn(),
}))

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: (...args: unknown[]) => mocks.validateApiKey(...args),
    createServiceClientNoCookies: vi.fn(() => createTableMockSupabase({}).supabase),
  }
})

vi.mock('@/lib/auth/rate-limit-http', () => ({
  checkRateLimit: (...args: unknown[]) => mocks.checkRateLimit(...args),
}))

vi.mock('../skills', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skills')>()),
  loadAllSkills: vi.fn().mockResolvedValue([]),
}))

import { handleMcpRequest } from '../server'
import { isUncountedMcpMethod, UNCOUNTED_RATE_LIMIT } from '../public-tools'

const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'
const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const KEY_ID = '22222222-2222-4222-8222-222222222222'

function rpc(method: string, params?: Record<string, unknown>, token: string | null = 'gnubok_sk_agent'): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method, ...(params ? { params } : {}) }),
  })
}

const VALID = {
  userId: 'user-1',
  companyId: COMPANY_ID,
  apiKeyId: KEY_ID,
  apiKeyName: 'Agent key',
  scopes: ['companies:read'],
  mode: 'live',
  unattendedCommitLimit: null,
  allowedCompanyIds: null,
  readOnlyCompanyIds: null,
  serviceAccount: null,
}

// The database's answer for a key whose minute is used up: a counted call is
// refused, an uncounted one is authenticated.
const OVER_LIMIT = (_token: string, options?: { count?: boolean }) =>
  options?.count === false
    ? VALID
    : {
        error: 'Rate limit exceeded',
        status: 429,
        rateLimit: { retryAfterSeconds: 40, limitPerMinute: 100, apiKeyId: KEY_ID, userId: 'user-1', companyId: COMPANY_ID },
      }

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.checkRateLimit.mockResolvedValue({ ok: true })
  mocks.validateApiKey.mockResolvedValue(VALID)
})

describe('isUncountedMcpMethod', () => {
  it('counts a method that is not a string, so a malformed request reaches the method-not-found answer', () => {
    expect(isUncountedMcpMethod(1)).toBe(false)
    expect(isUncountedMcpMethod(undefined)).toBe(false)
  })

  it('leaves the handshake, the catalog and notifications out of the count, and counts the work', () => {
    for (const method of ['initialize', 'ping', 'tools/list', 'prompts/list', 'resources/list', 'resources/templates/list', 'skills/list', 'skills/get', 'notifications/cancelled']) {
      expect(isUncountedMcpMethod(method), method).toBe(true)
    }
    for (const method of ['tools/call', 'resources/read', 'prompts/get', 'tasks/get', 'tasks/cancel', 'made/up']) {
      expect(isUncountedMcpMethod(method), method).toBe(false)
    }
  })
})

describe('MCP handshake and the per-minute limit', () => {
  it('validates initialize, tools/list and ping without counting them, and counts tools/call', async () => {
    await handleMcpRequest(rpc('initialize', { protocolVersion: '2025-06-18' }))
    await handleMcpRequest(rpc('tools/list'))
    await handleMcpRequest(rpc('ping'))
    await handleMcpRequest(rpc('tools/call', { name: 'gnubok_list_skills', arguments: {} }))

    expect(mocks.validateApiKey.mock.calls).toEqual([
      ['gnubok_sk_agent', { count: false }],
      ['gnubok_sk_agent', { count: false }],
      ['gnubok_sk_agent', { count: false }],
      ['gnubok_sk_agent', { count: true }],
    ])
  })

  it('lets a key over its limit reconnect and list tools, while its tool calls still answer RATE_LIMITED', async () => {
    mocks.validateApiKey.mockImplementation(async (...args: unknown[]) => OVER_LIMIT(args[0] as string, args[1] as { count?: boolean }))

    for (let i = 0; i < 5; i++) {
      expect((await handleMcpRequest(rpc('initialize', { protocolVersion: '2025-06-18' }))).status).toBe(200)
      const list = await handleMcpRequest(rpc('tools/list'))
      expect(list.status).toBe(200)
      expect(Array.isArray((await list.json()).result.tools)).toBe(true)
    }

    const call = await handleMcpRequest(rpc('tools/call', { name: 'gnubok_list_customers', arguments: {} }))
    const payload = JSON.parse((await call.json()).result.content[0].text)
    expect(payload.error).toMatchObject({ code: 'RATE_LIMITED', details: { retry_after_seconds: 40, limit_per_minute: 100 } })
  })

  it('holds the uncounted requests to a ceiling per key, ten times the default limit', async () => {
    mocks.checkRateLimit.mockResolvedValue({ ok: false, response: new Response('slow down', { status: 429 }) })

    const list = await handleMcpRequest(rpc('tools/list'))

    expect(list.status).toBe(429)
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ prefix: 'mcp:uncounted', identifier: KEY_ID, ...UNCOUNTED_RATE_LIMIT, defer: expect.any(Function) })
    expect(UNCOUNTED_RATE_LIMIT.maxRequests).toBe(1000)
  })

  it('does not put a counted tools/call through that ceiling', async () => {
    await handleMcpRequest(rpc('tools/call', { name: 'gnubok_list_skills', arguments: {} }))
    expect(mocks.checkRateLimit).not.toHaveBeenCalled()
  })

  it('answers the handshake when the ceiling cannot be checked', async () => {
    mocks.checkRateLimit.mockRejectedValue(new Error('redis unreachable'))
    const response = await handleMcpRequest(rpc('initialize', { protocolVersion: '2025-06-18' }))
    expect(response.status).toBe(200)
  })

  it('still challenges an unknown token on the handshake, before any ceiling', async () => {
    mocks.validateApiKey.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    const response = await handleMcpRequest(rpc('initialize', { protocolVersion: '2025-06-18' }))
    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('error="invalid_token"')
    expect(mocks.checkRateLimit).not.toHaveBeenCalled()
  })

  it('still answers 401 to a tokenless tool call that needs a company', async () => {
    const response = await handleMcpRequest(rpc('tools/call', { name: 'gnubok_list_customers', arguments: {} }, null))
    expect(response.status).toBe(401)
    expect(mocks.validateApiKey).not.toHaveBeenCalled()
  })
})
