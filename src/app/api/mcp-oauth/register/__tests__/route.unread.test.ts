import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'
import { createQueuedMockSupabase } from '@/tests/helpers'

// Client registration while the allowlist cannot be read. A client told 400
// invalid_redirect_uri gives the connection up, although its URI is fine.

const db = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: () => db.current,
}))
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit: vi.fn().mockResolvedValue({ ok: true }) }))

import { POST } from '../route'

const register = (redirect_uris: string[]) =>
  POST(
    new Request('http://localhost/api/mcp-oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris }),
    }),
  )

describe('POST /api/mcp-oauth/register', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  beforeEach(() => {
    mock = createQueuedMockSupabase()
    db.current = mock.supabase
  })

  it.each(RESOLVER_FAILURES)('answers 503 temporarily_unavailable when the allowlist does not answer: %s', async (_case, error) => {
    mock.enqueueMany([{ error }, { error }, { error }, { error }])
    const response = await register(['https://tool.example/cb'])
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    const body = await response.json()
    expect(body.error).toBe('temporarily_unavailable')
    expect(body).not.toHaveProperty('client_id')
    // Nothing about the URI, so the answer tells no one what is registered.
    expect(JSON.stringify(body)).not.toContain('tool.example')
  })

  it('answers server_error, and no wait, for a fault that stays', async () => {
    mock.enqueue({ error: { code: '42501', message: 'permission denied' } })
    const response = await register(['https://tool.example/cb'])
    expect(response.status).toBe(500)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect((await response.json()).error).toBe('server_error')
  })

  it('still refuses a URI no client holds with 400, and registers a built-in one without the database', async () => {
    mock.enqueueMany([{ data: [] }, { data: [] }])
    const refused = await register(['https://evil.example/cb'])
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).toBe('invalid_redirect_uri')

    mock.supabase.from.mockClear()
    expect((await register(['https://claude.ai/api/oauth/callback'])).status).toBe(201)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })
})
