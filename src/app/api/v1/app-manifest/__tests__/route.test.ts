/**
 * GET /api/v1/app-manifest: the phone app's tiles for the calling person.
 *
 * Runs the real handler through the real v1 wrapper with `validateApiKey`
 * and the service client mocked. The company's menu gates and the
 * multi-user state are mocked at their loaders; the tile rules themselves
 * are covered in lib/navigation/__tests__/mobile-tiles.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NavGateContext } from '@/lib/navigation/nav-gates'

beforeAll(() => {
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

vi.mock('@/lib/agent/ask/ui-map', () => ({ loadNavGateContext: vi.fn() }))

vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn() }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { loadNavGateContext } from '@/lib/agent/ask/ui-map'
import { getMultiUserState, isMembershipDormant } from '@/lib/entitlements/multi-user'
import { GET } from '../route'
import { createTableMockSupabase } from '@/tests/helpers'
import { toHandle } from '@/lib/handles'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockNav = loadNavGateContext as ReturnType<typeof vi.fn>
const mockMultiUser = getMultiUserState as ReturnType<typeof vi.fn>

const USER_ID = '0d1d0000-0000-4000-8000-000000000003'
const COMPANY_A = '8fd5b1f4-0000-4000-8000-00000000000a'
const COMPANY_B = '8fd5b1f4-0000-4000-8000-00000000000b'

/** The service client the wrapper hands the route, answering per table. */
function serviceClient(memberships: { data?: unknown; error?: unknown }) {
  const mock = createTableMockSupabase()
  mock.setTable('company_members', memberships)
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

function membership(companyId: string, role: string, name: string, joinedAt = '2026-01-01T00:00:00Z') {
  return {
    id: `m-${companyId}`,
    role,
    joined_at: joinedAt,
    company_id: companyId,
    companies: {
      name,
      org_number: '556677-8899',
      entity_type: 'aktiebolag',
      archived_at: null,
      company_settings: { company_name: null },
    },
  }
}

function nav(overrides: Partial<NavGateContext> = {}): NavGateContext {
  return {
    entityType: 'aktiebolag',
    surface: { hidden: [], notForLegalForm: [] },
    dimensionsEnabled: false,
    salesOrdersEnabled: false,
    quotesEnabled: true,
    hasWebshop: false,
    hasMileage: false,
    hasExpenseClaims: false,
    hasPosSales: false,
    hasSpend: false,
    arkivEnabled: false,
    agentsEnabled: false,
    inkorgV2Enabled: true,
    autogiroEnabled: false,
    capabilities: [],
    hiddenNavHrefs: new Set(),
    ...overrides,
  }
}

function validKey(over: Record<string, unknown> = {}) {
  return {
    userId: USER_ID,
    companyId: COMPANY_A,
    apiKeyId: 'ak_1',
    apiKeyName: 'App',
    scopes: ['companies:read', 'documents:read', 'documents:write', 'invoices:read', 'invoices:write'],
    mode: 'live',
    unattendedCommitLimit: null,
    allowedCompanyIds: null,
    readOnlyCompanyIds: null,
    ...over,
  }
}

function makeRequest(query = '', withKey = true): Request {
  return new Request(`https://x.test/api/v1/app-manifest${query}`, {
    headers: withKey ? { Authorization: 'Bearer test-fixture-not-a-real-key' } : {},
  })
}

type GetCtx = Parameters<typeof GET>[1]
const staticRouteContext = () => ({ params: undefined }) as unknown as GetCtx

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(validKey())
  serviceClient({ data: [], error: null })
  mockNav.mockResolvedValue(nav())
  mockMultiUser.mockResolvedValue({ state: 'entitled', graceEndsAt: null })
})

describe('GET /api/v1/app-manifest: authentication', () => {
  it('returns 401 without a bearer token', async () => {
    const res = await GET(makeRequest('', false), staticRouteContext())
    expect(res.status).toBe(401)
    expect((await res.json()).error.code).toBe('UNAUTHORIZED')
  })

  it('returns 401 for a key that does not validate', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    const res = await GET(makeRequest(), staticRouteContext())
    expect(res.status).toBe(401)
  })
})

describe('GET /api/v1/app-manifest: the manifest', () => {
  it('returns each company with the role and the tiles open there', async () => {
    serviceClient({ data: [membership(COMPANY_A, 'owner', 'Acme AB')], error: null })
    const res = await GET(makeRequest(), staticRouteContext())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toEqual({
      min_app_version: '1.0.0',
      tiles_version: 1,
      companies: [
        {
          id: COMPANY_A,
          handle: toHandle('company', COMPANY_A),
          name: 'Acme AB',
          org_number: '556677-8899',
          entity_type: 'aktiebolag',
          role: 'owner',
          tiles: [{ id: 'capture' }, { id: 'inbox' }, { id: 'invoices', can_create: true, can_send: true }],
        },
      ],
      next_cursor: null,
    })
    expect(mockNav).toHaveBeenCalledWith(expect.anything(), COMPANY_A)
  })

  it('names the company by its display name when the settings hold one', async () => {
    const row = membership(COMPANY_A, 'owner', 'Acme AB')
    row.companies.company_settings = { company_name: 'Acme Bygg AB' } as never
    serviceClient({ data: [row], error: null })
    const body = await (await GET(makeRequest(), staticRouteContext())).json()
    expect(body.data.companies[0].name).toBe('Acme Bygg AB')
  })

  it('answers an invoicing-only person whose key cannot hold companies:read', async () => {
    mockValidate.mockResolvedValue(validKey({ scopes: ['invoices:read', 'invoices:write', 'customers:read'] }))
    serviceClient({ data: [membership(COMPANY_A, 'invoicer', 'Acme AB')], error: null })
    const res = await GET(makeRequest(), staticRouteContext())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.companies[0].role).toBe('invoicer')
    expect(body.data.companies[0].tiles).toEqual([{ id: 'invoices', can_create: true, can_send: true }])
    // No companies:read, so no company profile.
    expect(body.data.companies[0]).toMatchObject({ id: COMPANY_A, name: null, org_number: null, entity_type: null })
  })

  it('returns no company profile to a key without companies:read', async () => {
    mockValidate.mockResolvedValue(validKey({ scopes: ['documents:read'] }))
    serviceClient({ data: [membership(COMPANY_A, 'owner', 'Acme AB')], error: null })
    const body = await (await GET(makeRequest(), staticRouteContext())).json()
    expect(body.data.companies).toEqual([
      expect.objectContaining({ id: COMPANY_A, name: null, org_number: null, entity_type: null, tiles: [{ id: 'inbox' }] }),
    ])
  })

  it('gives a viewer the reading tiles only', async () => {
    serviceClient({ data: [membership(COMPANY_A, 'viewer', 'Acme AB')], error: null })
    const body = await (await GET(makeRequest(), staticRouteContext())).json()
    expect(body.data.companies[0].tiles).toEqual([
      { id: 'inbox' },
      { id: 'invoices', can_create: false, can_send: false },
    ])
  })

  it('leaves out a company where no tile is open', async () => {
    serviceClient({
      data: [membership(COMPANY_A, 'owner', 'Acme AB'), membership(COMPANY_B, 'owner', 'Beta AB')],
      error: null,
    })
    mockNav.mockImplementation(async (_s: unknown, companyId: string) =>
      companyId === COMPANY_B ? nav({ surface: { hidden: ['inbox', 'invoicing'], notForLegalForm: [] } }) : nav(),
    )
    const body = await (await GET(makeRequest(), staticRouteContext())).json()
    expect(body.data.companies.map((c: { id: string }) => c.id)).toEqual([COMPANY_A])
  })

  it('leaves out a non-owner membership in a company whose multi-user plan has lapsed', async () => {
    serviceClient({ data: [membership(COMPANY_A, 'member', 'Acme AB')], error: null })
    expect(isMembershipDormant('member', 'frozen')).toBe(true)
    mockMultiUser.mockResolvedValue({ state: 'frozen', graceEndsAt: null })
    const body = await (await GET(makeRequest(), staticRouteContext())).json()
    expect(body.data.companies).toEqual([])
  })

  it('applies the key\'s company allowlist to the membership read', async () => {
    mockValidate.mockResolvedValue(validKey({ allowedCompanyIds: [COMPANY_A] }))
    const { findCall } = serviceClient({ data: [], error: null })
    await GET(makeRequest(), staticRouteContext())
    expect(findCall('company_members', 'in')).toEqual(['company_id', [COMPANY_A]])
    expect(findCall('company_members', 'eq')).toEqual(['user_id', USER_ID])
  })

  it('pages at most 25 companies and returns a cursor for the rest', async () => {
    const rows = Array.from({ length: 26 }, (_, i) =>
      membership(`8fd5b1f4-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, 'owner', `Bolag ${i}`, `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`),
    )
    const { findCall } = serviceClient({ data: rows, error: null })
    const body = await (await GET(makeRequest('?limit=500'), staticRouteContext())).json()
    expect(findCall('company_members', 'limit')).toEqual([26])
    expect(body.data.companies).toHaveLength(25)
    expect(typeof body.data.next_cursor).toBe('string')
  })

  it('answers a failed membership read with the v1 error envelope', async () => {
    serviceClient({ data: null, error: { message: 'boom', code: 'XX000' } })
    const res = await GET(makeRequest(), staticRouteContext())
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect((await res.json()).error.code).toBeTruthy()
  })
})
