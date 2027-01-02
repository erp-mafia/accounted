import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const requireAuthMock = vi.fn()

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const CTX = { params: Promise.resolve({}) }
import { OAUTH_MCP_KEY_NAME } from '@/lib/auth/api-keys'
import { GET } from '../route'

/** A key an MCP sign-in minted. */
const signIn = (client: string | null) => ({ id: `signin-${client}`, name: OAUTH_MCP_KEY_NAME, client, created_at: '2026-09-01T10:00:00Z' })

describe('GET /api/onboarding/ai-status', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
  })

  it('returns 401 when the user is not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const response = await GET(createMockRequest('/api/onboarding/ai-status'), CTX)
    expect(response.status).toBe(401)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('returns the connected clients from one api_keys read scoped to the caller', async () => {
    enqueue({ data: [signIn('claude'), signIn(null), signIn('cursor')], error: null })
    const { status, body } = await parseJsonResponse<{ data: { connected: string[]; agentConnected: boolean } }>(
      await GET(createMockRequest('/api/onboarding/ai-status'), CTX),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ connected: ['claude'], agentConnected: true })
    // No ledger, no findings: the poll costs exactly this one read.
    expect(supabase.from.mock.calls).toEqual([['api_keys']])
    expect(findCalls('api_keys', 'eq')).toContainEqual(['user_id', 'user-1'])
    expect(findCalls('api_keys', 'is')).toContainEqual(['revoked_at', null])
  })

  it('reads a key that names no client as a connected agent', async () => {
    enqueue({ data: [signIn(null)], error: null })
    const { body } = await parseJsonResponse<{ data: { connected: string[]; agentConnected: boolean } }>(
      await GET(createMockRequest('/api/onboarding/ai-status'), CTX),
    )
    expect(body.data).toEqual({ connected: [], agentConnected: true })
  })

  it('reads an API key an MCP client has used as a connected agent', async () => {
    enqueue({ data: [{ id: 'key-1', name: 'My agent', client: null, created_at: '2026-12-01T10:00:00Z' }], error: null })
    enqueue({ data: [{ sequence: 7 }], error: null })
    const { body } = await parseJsonResponse<{ data: { connected: string[]; agentConnected: boolean } }>(
      await GET(createMockRequest('/api/onboarding/ai-status'), CTX),
    )
    expect(body.data).toEqual({ connected: [], agentConnected: true })
  })

  it('reads no live key as not connected', async () => {
    enqueue({ data: [], error: null })
    const { body } = await parseJsonResponse<{ data: { connected: string[]; agentConnected: boolean } }>(
      await GET(createMockRequest('/api/onboarding/ai-status'), CTX),
    )
    expect(body.data).toEqual({ connected: [], agentConnected: false })
  })

  it('answers 500, not an empty list, when the read fails', async () => {
    enqueue({ data: null, error: { message: 'connection reset' } })
    const response = await GET(createMockRequest('/api/onboarding/ai-status'), CTX)
    expect(response.status).toBe(500)
  })
})
