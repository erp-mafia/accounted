import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createServiceRoleClient: vi.fn(),
  syncNyehandelOrders: vi.fn(),
  hasCapability: vi.fn(),
  registryGet: vi.fn(),
}))

vi.mock('@/lib/supabase/service-client', () => ({ createServiceRoleClient: mocks.createServiceRoleClient }))
vi.mock('@/lib/extensions/registry', () => ({ extensionRegistry: { get: mocks.registryGet } }))
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: mocks.hasCapability }))
vi.mock('@/extensions/general/nyehandel/lib/order-sync', () => ({ syncNyehandelOrders: mocks.syncNyehandelOrders }))
vi.mock('@/lib/observability', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))

import { GET } from '../route'
import { createQueuedMockSupabase } from '@/tests/helpers'

const request = (secret = 'test-cron-secret') =>
  new Request('https://app.testbrand.example/api/extensions/nyehandel/orders/cron', {
    headers: { authorization: `Bearer ${secret}` },
  })

describe('GET /api/extensions/nyehandel/orders/cron', () => {
  let db: ReturnType<typeof createQueuedMockSupabase>

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('CRON_SECRET', 'test-cron-secret')
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.testbrand.example')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key')
    vi.stubEnv('NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY', 'test-key')
    db = createQueuedMockSupabase()
    mocks.createServiceRoleClient.mockReturnValue(db.supabase)
    mocks.registryGet.mockReturnValue({ id: 'nyehandel' })
    mocks.hasCapability.mockResolvedValue(true)
  })
  afterEach(() => vi.unstubAllEnvs())

  it('refuses a caller without the cron secret', async () => {
    expect((await GET(request('wrong'))).status).toBe(401)
    expect(mocks.syncNyehandelOrders).not.toHaveBeenCalled()
  })

  it('syncs the active connections that have the nightly feed on', async () => {
    const connection = { id: 'conn-1', company_id: 'company-1', status: 'active' }
    db.enqueue({ data: [connection] })
    mocks.syncNyehandelOrders.mockResolvedValue({ inserted: 3, updated: 0 })
    const res = await GET(request())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ processed: 1, inserted: 3 })
    expect(mocks.hasCapability).toHaveBeenCalledWith(db.supabase, 'company-1', 'nyehandel_sync')
    expect(mocks.syncNyehandelOrders).toHaveBeenCalledWith(db.supabase, connection, expect.anything(), expect.any(Number))
    const filters = db.findCalls('nyehandel_connections', 'eq')
    expect(filters).toContainEqual(['status', 'active'])
    expect(filters).toContainEqual(['transaction_sync_enabled', true])
  })

  it('answers 200 with nothing processed on an installation without the key', async () => {
    vi.stubEnv('NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY', '')
    db.enqueue({ count: 0 })
    const res = await GET(request())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ message: 'Nyehandel not configured', processed: 0 })
    expect(mocks.syncNyehandelOrders).not.toHaveBeenCalled()
  })
})
