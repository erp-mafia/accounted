/**
 * DELETE /system-connection: the company ends its ombud connection in the
 * app (the settings card's Koppla från). The row goes 'revoked', which stops
 * the background reads on system credentials and clears the migration reset's
 * "active integrations" blocker. A write that failed must not read as done:
 * the row would still count as live in both places.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockCreateClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createClient: (...a: unknown[]) => mockCreateClient(...a),
}))

const mockMarkConnectionRevoked = vi.fn()
vi.mock('../lib/connection-store', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, markConnectionRevoked: (...a: unknown[]) => mockMarkConnectionRevoked(...a) }
})

import { skatteverketExtension } from '../index'
import type { ExtensionContext } from '@/lib/extensions/types'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse, testRoutes } from '@/tests/helpers'
import { extensionRegistry } from '@/lib/extensions/registry'
import { DELETE as dispatch } from '@/app/api/extensions/ext/[...path]/route'

function findRoute() {
  const route = testRoutes(skatteverketExtension).find(
    (r) => r.method === 'DELETE' && r.path === '/system-connection'
  )
  if (!route) throw new Error('DELETE /system-connection not registered')
  return route
}

function contextWithRole(role: string | null): ExtensionContext {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq']) chain[m] = vi.fn(() => chain)
  chain.maybeSingle = vi.fn(async () => ({ data: role ? { role } : null, error: null }))
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req_test',
    supabase: { from: vi.fn(() => chain) },
  } as unknown as ExtensionContext
}

const request = () =>
  new Request('http://localhost/api/extensions/ext/skatteverket/system-connection', { method: 'DELETE' })

const ENV_KEYS = ['SKATTEVERKET_ENABLED', 'SKATTEVERKET_ENVIRONMENT']
let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  vi.clearAllMocks()
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  mockMarkConnectionRevoked.mockResolvedValue(true)
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe('DELETE /system-connection', () => {
  it('revokes the company row and says so', async () => {
    const res = await findRoute().handler(request(), contextWithRole('owner'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(mockMarkConnectionRevoked).toHaveBeenCalledTimes(1)
    expect(mockMarkConnectionRevoked.mock.calls[0][0]).toBe('company-1')
  })

  it('a failed write is a 500, never a success: the row still counts as live', async () => {
    mockMarkConnectionRevoked.mockResolvedValue(false)
    const res = await findRoute().handler(request(), contextWithRole('owner'))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.success).toBeUndefined()
    expect(body.error).toBe('Ombudet kunde inte kopplas från. Försök igen.')
  })

  it('a viewer is refused before anything is written', async () => {
    const res = await findRoute().handler(request(), contextWithRole('viewer'))
    expect(res.status).toBe(403)
    expect(mockMarkConnectionRevoked).not.toHaveBeenCalled()
  })
})

describe('DELETE /system-connection through the extension dispatcher', () => {
  beforeEach(() => {
    process.env.SKATTEVERKET_ENABLED = 'true'
    extensionRegistry.clear()
    extensionRegistry.register(skatteverketExtension)
  })
  afterEach(() => extensionRegistry.clear())

  it('401 without a session: nothing is revoked', async () => {
    const { supabase } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'Not authenticated' } })
    mockCreateClient.mockResolvedValue(supabase)

    const response = await dispatch(
      createMockRequest('/api/extensions/ext/skatteverket/system-connection', { method: 'DELETE' }),
      { params: Promise.resolve({ path: ['skatteverket', 'system-connection'] }) },
    )
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(mockMarkConnectionRevoked).not.toHaveBeenCalled()
  })
})
