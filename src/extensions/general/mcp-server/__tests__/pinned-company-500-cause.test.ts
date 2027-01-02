import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'

/**
 * A pinned connection (`?company=<uuid>`) whose membership read fails answers
 * 500 with JSON-RPC -32603. The endpoint made that answer from the error and
 * logged nothing, so the extension dispatcher's "extension call answered 500"
 * was all the error tracker got, without a cause. The judge is what reaches
 * the error tracker (a fake observability sink), through the real dispatcher
 * and the real MCP endpoint.
 */

const DEFAULT_COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const PINNED_COMPANY_ID = '22222222-2222-4222-8222-222222222222'

const mocks = vi.hoisted(() => ({
  membership: { data: null, error: null } as { data: unknown; error: unknown },
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})

/** The service client the endpoint reads the pin's membership through. */
function serviceClient() {
  const membershipChain: Record<string, ReturnType<typeof vi.fn>> = {}
  Object.assign(membershipChain, {
    select: vi.fn(() => membershipChain),
    eq: vi.fn(() => membershipChain),
    is: vi.fn(() => membershipChain),
    maybeSingle: vi.fn(async () => mocks.membership),
  })
  return {
    from: vi.fn((table: string) => {
      if (table === 'company_members') return membershipChain
      throw new Error(`Unexpected table: ${table}`)
    }),
  }
}

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: vi.fn(async () => ({
      userId: 'user-1',
      companyId: DEFAULT_COMPANY_ID,
      scopes: ['companies:read', 'pending_operations:read'],
      apiKeyId: 'key-1',
      apiKeyName: 'Test Key',
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
    })),
    createServiceClientNoCookies: vi.fn(() => serviceClient()),
  }
})

import { extensionRegistry } from '@/lib/extensions/registry'
import {
  registerObservabilitySink,
  resetObservabilitySink,
  type ObservabilityContext,
  type ObservabilityLevel,
} from '@/lib/observability/sink'
import { POST } from '@/app/api/extensions/ext/[...path]/route'
import { mcpServerExtension } from '../index'

interface Captured {
  kind: 'exception' | 'message'
  error?: { name?: string; message?: string; code?: unknown }
  message?: string
  level?: ObservabilityLevel
  context: ObservabilityContext
}

// The shape supabase-js hands back for a failed query: a plain object whose
// `details` may echo row values.
const statementTimeout = {
  message: 'canceling statement due to statement timeout',
  code: '57014',
  details: 'Failing row contains (Anna Andersson, anna.andersson@example.se).',
  hint: null,
}

function pinnedCall(): Request {
  const url = new URL('http://localhost:3000/api/extensions/ext/mcp-server/mcp')
  url.searchParams.set('company', PINNED_COMPANY_ID)
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gnubok_list_pending_operations', arguments: {} } }),
  })
}

function call(request: Request) {
  return POST(request, { params: Promise.resolve({ path: ['mcp-server', 'mcp'] }) })
}

describe('MCP endpoint: a pin that cannot be verified leaves its cause', () => {
  let events: Captured[]

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://abcdefgh.supabase.co')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
    eventBus.clear()
    extensionRegistry.clear()
    extensionRegistry.register(mcpServerExtension)
    events = []
    registerObservabilitySink({
      name: 'fake',
      captureException(error, context) {
        events.push({ kind: 'exception', error: error as Captured['error'], context })
      },
      captureMessage(message, level, context) {
        events.push({ kind: 'message', message, level, context })
      },
      flush: async () => true,
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    resetObservabilitySink()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  // The first call loads the MCP server and its tools, which can take longer
  // than the default 5 s under full-suite load; the same budget as the other
  // endpoint tests here.
  it('logs the failed membership read once, with its message and never its row values; the answer is unchanged', async () => {
    mocks.membership = { data: null, error: statementTimeout }

    const res = await call(pinnedCall())

    // The answer is the endpoint's own, as before.
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: -32603,
        message: 'Could not verify the pinned company: Failed to resolve company membership: canceling statement due to statement timeout',
      },
    })

    // One line, with the cause: the dispatcher adds no second, causeless one.
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('exception')
    expect(events[0].error?.message).toBe('Failed to resolve company membership: canceling statement due to statement timeout')
    expect(events[0].error?.code).toBe('INTERNAL_ERROR')
    expect(events[0].context).toMatchObject({
      logLevel: 'error',
      logMessage: 'pinned company could not be verified',
      module: 'mcp-server',
      companyId: PINNED_COMPANY_ID,
    })
    const reported = JSON.stringify(events)
    expect(reported).not.toContain('extension call answered 500')
    expect(reported).not.toContain('Failing row')
    expect(reported).not.toContain('Anna')
  }, 60_000)

  it('logs nothing for a pin the key cannot reach: a refusal, not a failure', async () => {
    mocks.membership = { data: null, error: null }

    const res = await call(pinnedCall())

    expect(res.status).toBe(200)
    expect((await res.json()).error.code).toBe(-32602)
    expect(events).toHaveLength(0)
  }, 60_000)
})
