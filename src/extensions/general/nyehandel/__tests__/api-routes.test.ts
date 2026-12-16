import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/auth/rate-limit-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/rate-limit-http')>()),
  checkRateLimit: vi.fn(),
}))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  requireCapability: vi.fn(),
}))
vi.mock('@/lib/sandbox/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sandbox/guard')>()),
  guardSandbox: vi.fn(),
}))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn() }))
// The client and the sync have suites of their own.
vi.mock('../lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api-client')>()),
  verifyCredentials: vi.fn(),
}))
vi.mock('../lib/order-sync', () => ({ syncNyehandelOrders: vi.fn() }))

import { POST } from '@/app/api/extensions/ext/[...path]/route'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { capabilityBlockedResponse, requireCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { extensionRegistry } from '@/lib/extensions/registry'
import type { ExtensionContext } from '@/lib/extensions/types'
import { guardSandbox } from '@/lib/sandbox/guard'
import { createClient } from '@/lib/supabase/server'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { nyehandelExtension } from '../index'
import { verifyCredentials } from '../lib/api-client'
import { NyehandelApiError } from '../lib/api-error'
import { decryptCredential } from '../lib/credentials'
import { syncNyehandelOrders } from '../lib/order-sync'
import { IDENTIFIER, makeConnection } from './fixtures'

const BODY = { store_identifier: IDENTIFIER.toUpperCase(), client_id: 'klient', client_secret: 'hemlighet' }

function request(method: string, body?: unknown): Request {
  return new Request('https://app.example.test/api/extensions/ext/nyehandel/x', {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** The session client and the service client a route gets, each answering its queue in order. */
function setup(sessionResults: Array<{ data?: unknown; error?: unknown }> = [], serviceResults: typeof sessionResults = []) {
  const session = createQueuedMockSupabase()
  sessionResults.forEach(session.enqueue)
  const service = createQueuedMockSupabase()
  serviceResults.forEach(service.enqueue)
  vi.mocked(createServiceClientNoCookies).mockReturnValue(service.supabase as never)
  const ctx = {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'nyehandel',
    supabase: session.supabase,
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }
  const call = async (method: string, path: string, body?: unknown) => {
    const route = nyehandelExtension.apiRoutes?.find((entry) => entry.method === method && entry.path === path)
    if (!route) throw new Error(`${method} ${path} is not registered`)
    const handler = route.handler as (request: Request, ctx: ExtensionContext) => Promise<Response>
    const res = await handler(request(method, body), ctx as unknown as ExtensionContext)
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  return { session, service, ctx, call }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY', 'test-key')
  vi.mocked(checkRateLimit).mockResolvedValue({ ok: true } as Awaited<ReturnType<typeof checkRateLimit>>)
  vi.mocked(requireCapability).mockResolvedValue(null)
  vi.mocked(guardSandbox).mockResolvedValue(null)
  vi.mocked(verifyCredentials).mockResolvedValue(undefined)
})
afterEach(() => vi.unstubAllEnvs())

describe('without a session', () => {
  it('answers 401 and asks Nyehandel nothing', async () => {
    extensionRegistry.register(nyehandelExtension)
    const { supabase } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })
    vi.mocked(createClient).mockResolvedValue(supabase as never)
    const res = await POST(request('POST', BODY), { params: Promise.resolve({ path: ['nyehandel', 'connect'] }) })
    expect(res.status).toBe(401)
    expect(verifyCredentials).not.toHaveBeenCalled()
  })
})

describe('POST /connect', () => {
  it('verifies first, then stores the credentials encrypted on an active connection', async () => {
    const { call, service, ctx } = setup([{ data: [] }], [{ data: { id: 'conn-1' } }])
    expect(await call('POST', '/connect', BODY)).toEqual({ status: 200, body: { success: true, connection_id: 'conn-1' } })

    expect(verifyCredentials).toHaveBeenCalledWith(
      { identifier: IDENTIFIER, clientId: 'klient', clientSecret: 'hemlighet' },
      { deadlineMs: expect.any(Number) },
    )
    const row = service.findCall('nyehandel_connections', 'insert')?.[0] as Record<string, string>
    expect(row).toMatchObject({
      company_id: 'company-1',
      user_id: 'user-1',
      store_identifier: IDENTIFIER,
      status: 'active',
      transaction_sync_enabled: true,
    })
    // The first sync starts at the connection moment, not at the store's history.
    expect(row.last_order_synced_at).toBe(row.connected_at)
    expect(row.client_secret_encrypted).not.toContain('hemlighet')
    expect(decryptCredential(row.client_id_encrypted)).toBe('klient')
    expect(decryptCredential(row.client_secret_encrypted)).toBe('hemlighet')
    expect(ctx.emit).toHaveBeenCalledWith({
      type: 'nyehandel.connected',
      payload: { connectionId: 'conn-1', storeIdentifier: IDENTIFIER, userId: 'user-1', companyId: 'company-1' },
    })
  })

  it.each([
    [{ ...BODY, store_identifier: 'två ord' }, 'INVALID_IDENTIFIER'],
    [{ ...BODY, client_secret: '' }, 'MISSING_CREDENTIALS'],
    [undefined, 'INVALID_IDENTIFIER'],
  ])('answers 400 for %j', async (body, code) => {
    const { call } = setup()
    expect(await call('POST', '/connect', body)).toMatchObject({ status: 400, body: { code } })
    expect(verifyCredentials).not.toHaveBeenCalled()
  })

  it('stores nothing when Nyehandel refuses, says what to change and logs no secret', async () => {
    vi.mocked(verifyCredentials).mockRejectedValue(new NyehandelApiError('identifier_mismatch', 401, '/orders: Unauthenticated.'))
    const { call, service, ctx } = setup([{ data: [] }])
    const answer = await call('POST', '/connect', BODY)
    expect(answer).toMatchObject({ status: 400, body: { code: 'IDENTIFIER_MISMATCH' } })
    expect(answer.body.error).toContain('X-Identifier')
    expect(service.calls).toEqual([])
    expect(JSON.stringify(ctx.log.warn.mock.calls)).not.toContain('hemlighet')
  })

  it('answers 409 when the company already has the store', async () => {
    const { call } = setup([{ data: [{ id: 'conn-0' }] }])
    expect((await call('POST', '/connect', BODY)).status).toBe(409)
    expect(verifyCredentials).not.toHaveBeenCalled()
  })

  it('answers 409 when another company has it, and 500 when the row cannot be stored', async () => {
    const taken = setup([{ data: [] }], [{ error: { code: '23505', message: 'duplicate key' } }])
    expect((await taken.call('POST', '/connect', BODY)).status).toBe(409)
    const broken = setup([{ data: [] }], [{ error: { code: '57014', message: 'canceled' } }])
    const answer = await broken.call('POST', '/connect', BODY)
    expect(answer.status).toBe(500)
    expect(answer.body.error).not.toContain('canceled')
    expect(broken.ctx.emit).not.toHaveBeenCalled()
  })

  it('is dormant without its key', async () => {
    vi.stubEnv('NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY', '')
    const { call } = setup()
    expect(await call('POST', '/connect', BODY)).toMatchObject({ status: 503, body: { code: 'NOT_CONFIGURED' } })
  })

  it('is closed without the capability, and to the sandbox', async () => {
    vi.mocked(requireCapability).mockResolvedValueOnce(capabilityBlockedResponse(CAPABILITY.nyehandel_sync))
    expect((await setup().call('POST', '/connect', BODY)).status).toBe(403)
    expect(requireCapability).toHaveBeenCalledWith(expect.anything(), 'company-1', 'nyehandel_sync')

    vi.mocked(guardSandbox).mockResolvedValueOnce(Response.json({ error: 'sandbox' }, { status: 403 }) as never)
    expect((await setup().call('POST', '/connect', BODY)).status).toBe(403)
    expect(verifyCredentials).not.toHaveBeenCalled()
  })
})

describe('GET /status', () => {
  it('lists the stores without their credentials, and says whether the installation is configured', async () => {
    const row = { id: 'conn-1', status: 'active', store_identifier: IDENTIFIER, connected_at: '2026-12-01T00:00:00Z' }
    const { call, session } = setup([{ data: [row] }])
    expect((await call('GET', '/status')).body).toEqual({ configured: true, connection: row, connections: [row] })
    const columns = String(session.findCall('nyehandel_connections', 'select')?.[0])
    expect(columns).not.toContain('encrypted')

    vi.stubEnv('NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY', '')
    expect((await setup([{ data: [] }]).call('GET', '/status')).body.configured).toBe(false)
  })
})

describe('the shared feed routes', () => {
  it('POST /sync runs the store on the service client, and answers 404 without one', async () => {
    const connection = makeConnection()
    vi.mocked(syncNyehandelOrders).mockResolvedValue({ fetched: 1, inserted: 1 } as never)
    const { call, service } = setup([], [{ data: [connection] }])
    expect(await call('POST', '/sync', { connection_id: 'conn-1' })).toMatchObject({
      status: 200,
      body: { success: true, transactions: { fetched: 1 } },
    })
    expect(syncNyehandelOrders).toHaveBeenCalledWith(service.supabase, connection, undefined, expect.any(Number))

    expect((await setup([], [{ data: [] }]).call('POST', '/sync')).status).toBe(404)
  })

  it('POST /sync answers the sentence that says what to change, not a generic retry', async () => {
    vi.mocked(syncNyehandelOrders).mockRejectedValue(new NyehandelApiError('scope_missing', 400, 'token: invalid_scope'))
    const { call } = setup([], [{ data: [makeConnection()] }])
    const answer = await call('POST', '/sync')
    expect(answer.status).toBe(502)
    expect(answer.body.error).toContain('Hämta för Ordrar')
  })

  it('POST /backfill moves the cursor to midnight in Sweden on the chosen day', async () => {
    vi.mocked(syncNyehandelOrders).mockResolvedValue({ fetched: 0 } as never)
    const { call, session } = setup([{ data: null }], [{ data: [makeConnection()] }])
    const answer = await call('POST', '/backfill', { from: '2026-11-15', include_booked: true })
    expect(answer).toMatchObject({ status: 200, body: { from: '2026-11-14T23:00:00.000Z' } })
    expect(session.findCall('nyehandel_connections', 'update')?.[0]).toMatchObject({
      last_order_synced_at: '2026-11-14T23:00:00.000Z',
    })
    expect((await setup().call('POST', '/backfill', { from: 'igår' })).status).toBe(400)
  })

  it('DELETE /disconnect wipes the credentials and the sync position', async () => {
    const { call, session, ctx } = setup([
      { data: [{ id: 'conn-1', status: 'active', store_identifier: IDENTIFIER }] },
      { data: null },
    ])
    expect((await call('DELETE', '/disconnect', { connection_id: 'conn-1' })).status).toBe(200)
    expect(session.findCall('nyehandel_connections', 'update')?.[0]).toMatchObject({
      status: 'revoked',
      client_id_encrypted: null,
      client_secret_encrypted: null,
      sync_resume: null,
    })
    expect(ctx.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'nyehandel.disconnected',
        payload: expect.objectContaining({ storeIdentifier: IDENTIFIER, reason: 'user' }),
      }),
    )
    expect((await setup([{ data: [] }]).call('DELETE', '/disconnect')).status).toBe(404)
  })
})
