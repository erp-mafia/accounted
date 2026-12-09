/**
 * POST /api/v1/me/devices and DELETE /api/v1/me/devices/:token
 *
 * The person's own push tokens: any valid key of a person, never a service
 * account; the token tied to the calling key; only the person's own token
 * removed.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { POST } from '../route'
import { DELETE } from '../[token]/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const USER_ID = 'a0000000-0000-4000-8000-000000000001'
const KEY_ID = 'b0000000-0000-4000-8000-000000000001'
const TOKEN = 'ExponentPushToken[abcdefghijklmnopqrstuv]'
const BASE = 'https://x.test/api/v1/me/devices'
const noParams = { params: Promise.resolve({}) }
const tokenParams = (token: string) => ({ params: Promise.resolve({ token }) })

function key(extra: Record<string, unknown> = {}) {
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: null,
    apiKeyId: KEY_ID,
    apiKeyName: 'Accounted',
    client: 'native_app',
    scopes: ['documents:read'],
    mode: 'live',
    allowedCompanyIds: null,
    readOnlyCompanyIds: null,
    unattendedCommitLimit: null,
    ...extra,
  })
}

/** The upsert and the delete answer `devices`; the read of the person's older tokens finds none. */
function client(devices: TableMockResult) {
  const mock = createTableMockSupabase({
    device_push_tokens: (calls) =>
      calls.some((c) => c.method === 'upsert' || c.method === 'delete') ? devices : { data: [] },
  })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

const post = (body: unknown) =>
  new Request(BASE, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

const del = (token: string) =>
  new Request(`${BASE}/${encodeURIComponent(token)}`, { method: 'DELETE', headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } })

const DEVICE = { token: TOKEN, platform: 'ios', app_version: '1.0.0', created_at: '2026-12-09T08:00:00.000Z', updated_at: '2026-12-09T08:00:00.000Z' }

beforeEach(() => {
  vi.clearAllMocks()
  key()
})

describe('POST /api/v1/me/devices', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    const mock = client({ data: DEVICE })
    expect((await POST(post({ token: TOKEN, platform: 'ios' }), noParams)).status).toBe(401)
    expect(mock.tables()).not.toContain('device_push_tokens')
  })

  it('400 for a token that is not an Expo push token, an unknown platform and an unknown field', async () => {
    for (const body of [
      { token: 'abc', platform: 'ios' },
      { token: TOKEN, platform: 'windows' },
      { token: TOKEN, platform: 'ios', user_id: USER_ID },
      { platform: 'ios' },
    ]) {
      const mock = client({ data: DEVICE })
      const res = await POST(post(body), noParams)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
      expect(mock.tables()).not.toContain('device_push_tokens')
    }
  })

  it('403 for a service account\'s key', async () => {
    key({ serviceAccount: { id: 'sa-1', name: 'Integration', companyId: 'c0000000-0000-4000-8000-000000000001' } })
    const mock = client({ data: DEVICE })
    const res = await POST(post({ token: TOKEN, platform: 'ios' }), noParams)
    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('PERSON_KEY_REQUIRED')
    expect(mock.tables()).not.toContain('device_push_tokens')
  })

  it('registers the token for the key\'s person, tied to the key, whatever scopes the key holds', async () => {
    const mock = client({ data: DEVICE })

    const res = await POST(post({ token: TOKEN, platform: 'ios', app_version: '1.0.0' }), noParams)

    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual(DEVICE)
    expect(mock.findCall('device_push_tokens', 'upsert')).toEqual([
      { user_id: USER_ID, token: TOKEN, platform: 'ios', app_version: '1.0.0', api_key_id: KEY_ID },
      { onConflict: 'token' },
    ])
  })
})

describe('DELETE /api/v1/me/devices/:token', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    const mock = client({ data: [{ token: TOKEN }] })
    expect((await DELETE(del(TOKEN), tokenParams(encodeURIComponent(TOKEN)))).status).toBe(401)
    expect(mock.tables()).not.toContain('device_push_tokens')
  })

  it('400 for a path that is not an Expo push token', async () => {
    const mock = client({ data: [] })
    const res = await DELETE(del('nope'), tokenParams('nope'))
    expect(res.status).toBe(400)
    expect(mock.tables()).not.toContain('device_push_tokens')
  })

  it('404 when the person has no such token', async () => {
    client({ data: [] })
    const res = await DELETE(del(TOKEN), tokenParams(TOKEN))
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('NOT_FOUND')
  })

  it('removes the person\'s own token, read from its encoded form, and answers 204', async () => {
    const mock = client({ data: [{ token: TOKEN }] })

    const res = await DELETE(del(TOKEN), tokenParams(encodeURIComponent(TOKEN)))

    expect(res.status).toBe(204)
    expect(mock.findCalls('device_push_tokens', 'eq')).toEqual([
      ['user_id', USER_ID],
      ['token', TOKEN],
    ])
  })
})
