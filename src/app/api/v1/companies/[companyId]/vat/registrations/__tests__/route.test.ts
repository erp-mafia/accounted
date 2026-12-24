/**
 * VAT registrations in other countries through the v1 door of the operation
 * registry (src/lib/operations/vat-registrations.ts):
 *   GET   /api/v1/companies/:companyId/vat/registrations       (vat-registrations.list)
 *   POST  /api/v1/companies/:companyId/vat/registrations       (vat-registrations.create)
 *   PATCH /api/v1/companies/:companyId/vat/registrations/:id   (vat-registrations.update)
 * The rules are covered in lib/vat/__tests__/vat-registrations.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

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
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET, POST } from '../route'
import { PATCH } from '../[id]/route'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ID = '6f1d0000-0000-4000-8000-000000000001'
const BASE = `https://x.test/api/v1/companies/${COMPANY}/vat/registrations`
const NEW = { country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9] }
const ROW = {
  id: ID,
  country: 'NL',
  vat_number: 'NL123456789B01',
  currency: 'EUR',
  rates: ['21.00', '9.00'],
  valid_from: null,
  valid_to: null,
  archived_at: null,
  accounts: [],
}

function makeClient(before: unknown[] = [ROW], after: unknown[] = [ROW]) {
  let reads = 0
  const client = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY, role: 'member' } },
    chart_of_accounts: { data: [] },
    vat_registrations: () => ({ data: reads++ === 0 ? before : after }),
    'rpc:save_vat_registration': { data: ID },
  })
  ;(createServiceClientNoCookies as ReturnType<typeof vi.fn>).mockReturnValue(client.supabase)
  return client
}

const request = (url: string, method: string, body?: unknown) =>
  new Request(url, {
    method,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
const params = (id?: string) => ({
  params: Promise.resolve<Record<string, string>>(id ? { companyId: COMPANY, id } : { companyId: COMPANY }),
})
const list = (query = '') => GET(request(`${BASE}${query}`, 'GET'), params())
const create = (body: unknown, query = '') => POST(request(`${BASE}${query}`, 'POST', body), params())
const update = (body: unknown, id = ID) => PATCH(request(`${BASE}/${id}`, 'PATCH', body), params(id))
const json = async (response: Response) => (await response.json()) as Record<string, never>

function key(scopes: string[]) {
  ;(validateApiKey as ReturnType<typeof vi.fn>).mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY,
    apiKeyId: 'key-1',
    scopes,
    mode: 'live',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  key(['reports:read', 'bookkeeping:write'])
})

describe('/api/v1/companies/:companyId/vat/registrations', () => {
  it('needs a key, and the scope of each method', async () => {
    makeClient()
    ;(validateApiKey as ReturnType<typeof vi.fn>).mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await list()).status).toBe(401)
    key(['reports:read'])
    expect((await create(NEW)).status).toBe(403)
    expect((await list()).status).toBe(200)
  })

  it('lists the registrations', async () => {
    makeClient()
    const response = await list()
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({
      data: { registrations: [{ vat_registration_id: ID, country: 'NL', rates: [21, 9], archived: false }] },
    })
  })

  it('creates one with its accounts, and a dry run only answers what it would add', async () => {
    const dry = makeClient([])
    const preview = await create(NEW, '?dry_run=true')
    expect(preview.status).toBe(200)
    expect(JSON.stringify(await json(preview))).toContain('Försäljning Nederländerna 21 %')
    expect(dry.findCall('rpc:save_vat_registration', 'rpc')).toBeUndefined()

    const client = makeClient([])
    const created = await create(NEW)
    expect(created.status).toBe(201)
    expect(await json(created)).toMatchObject({ data: { registration: { vat_registration_id: ID } } })
    expect(client.findCall('rpc:save_vat_registration', 'rpc')?.[0]).toMatchObject({
      p_company_id: COMPANY,
      p_registration_id: null,
      p_registration: { country: 'NL', rates: [21, 9] },
    })
  })

  it('answers 400 for a bad body, 409 for a second registration and 404 for an unknown one', async () => {
    makeClient([])
    expect((await create({ country: 'NL' })).status).toBe(400)
    makeClient([ROW])
    expect(await json(await create(NEW))).toMatchObject({ error: { code: 'VAT_REGISTRATION_EXISTS' } })
    makeClient([ROW])
    const unknown = await update({ archived: true }, '6f1d0000-0000-4000-8000-000000000009')
    expect(unknown.status).toBe(404)
    makeClient([ROW])
    expect((await update({})).status).toBe(400)
  })

  it('updates one with only what was sent', async () => {
    const client = makeClient([ROW], [{ ...ROW, valid_to: '2026-12-31' }])
    const response = await update({ valid_to: '2026-12-31' })
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({ data: { registration: { valid_to: '2026-12-31' } } })
    expect(client.findCall('rpc:save_vat_registration', 'rpc')?.[0]).toMatchObject({
      p_registration_id: ID,
      p_registration: { valid_to: '2026-12-31' },
      p_accounts: [],
    })
  })
})
