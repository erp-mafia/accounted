import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

// Route path ids are uuids: the route answers its 404 to anything else before it reads.
const KEY_1 = 'c8c83b92-0083-56e2-b168-e761940ba0b6'

const mockSupabase = {
  auth: { getUser: vi.fn(), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
  from: vi.fn(),
}

// api_key_companies is a service-role table and replace_api_key_allowlist is
// service-role only: the route replaces the set through createServiceClient
// (one RPC, one transaction), never through the session client.
const serviceSupabase = {
  from: vi.fn(),
  rpc: vi.fn(),
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
  createServiceClient: () => serviceSupabase,
}))

const getActiveCompanyIdMock = vi.fn()
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: (...args: unknown[]) => getActiveCompanyIdMock(...args),
}))

const requireWritePermissionMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWritePermissionMock(...args),
}))

const listUserCompaniesForPickerMock = vi.fn()
vi.mock('@/lib/company/company-picker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/company/company-picker')>()
  return {
    ...actual,
    listUserCompaniesForPicker: (...args: unknown[]) => listUserCompaniesForPickerMock(...args),
  }
})

import { DELETE, PATCH } from '../route'
import { POST as ROTATE } from '../rotate/route'

const mockUser = { id: 'user-1', email: 'test@test.se' }
const params = { params: Promise.resolve({ id: KEY_1 }) }

const ACTIVE = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const THIRD = '33333333-3333-4333-8333-333333333333'
const FOREIGN = '99999999-9999-4999-8999-999999999999'
const memberships = [
  { company_id: ACTIVE, name: 'Aktiva AB', role: 'owner' },
  { company_id: OTHER, name: 'Andra AB', role: 'owner' },
  { company_id: THIRD, name: 'Tredje AB', role: 'member' },
]

// The caller's own live key, homed in the active company.
const OWN_KEY = { id: KEY_1, user_id: 'user-1', company_id: ACTIVE }

/**
 * Chainable proxy over .select().eq().is().maybeSingle() (the key lookup) and
 * .update().eq().eq().is().select().maybeSingle(). Records the update payload
 * and every .eq()/.is() filter, so the tests can assert on tenant scoping
 * rather than trusting it. Every read resolves to the same result, and a
 * chain that is awaited directly (the revoke) does too.
 */
function setupFrom(
  result: { data?: unknown; error?: unknown },
  updateResult: { data?: unknown; error?: unknown } = result,
) {
  const updateSpy = vi.fn()
  const filters: Array<[string, unknown]> = []

  mockSupabase.from.mockImplementation(() => {
    const chain: Record<string, unknown> = {}
    let updating = false
    const handler: ProxyHandler<object> = {
      get(_t, prop) {
        if (prop === 'update') {
          return (payload: unknown) => {
            updateSpy(payload)
            updating = true
            return new Proxy(chain, handler)
          }
        }
        if (prop === 'eq' || prop === 'is') {
          return (col: string, val: unknown) => {
            filters.push([col, val])
            return new Proxy(chain, handler)
          }
        }
        if (prop === 'maybeSingle' || prop === 'single') {
          const r = updating ? updateResult : result
          return () =>
            Promise.resolve({ data: r.data ?? null, error: r.error ?? null })
        }
        if (prop === 'then') {
          const r = updating ? updateResult : result
          return (resolve: (value: unknown) => void) =>
            resolve({ data: r.data ?? null, error: r.error ?? null })
        }
        return () => new Proxy(chain, handler)
      },
    }
    return new Proxy(chain, handler)
  })

  return { updateSpy, filters }
}

/** Service-role stub: records every call per table, resolves per-table results. */
function setupServiceFrom(results: Record<string, { data?: unknown; error?: unknown }> = {}) {
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  serviceSupabase.from.mockImplementation((table: string) => {
    const result = { data: results[table]?.data ?? null, error: results[table]?.error ?? null }
    const chain: Record<string, unknown> = {}
    const handler: ProxyHandler<object> = {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) => resolve(result)
        }
        return (...args: unknown[]) => {
          calls.push({ table, method: String(prop), args })
          return new Proxy(chain, handler)
        }
      },
    }
    return new Proxy(chain, handler)
  })
  const find = (method: string) => calls.find((c) => c.table === 'api_key_companies' && c.method === method)?.args
  const findAll = (method: string) =>
    calls.filter((c) => c.table === 'api_key_companies' && c.method === method).map((c) => c.args)
  return { calls, find, findAll }
}

/** Service-role calls other than the read of the current rows: must stay empty. */
function writesAroundRpc(calls: Array<{ table: string; method: string }>) {
  return calls.filter((call) => !(call.table === 'api_key_companies' && (call.method === 'select' || call.method === 'eq')))
}

function patch(body: unknown) {
  return createMockRequest(`/api/settings/api-keys/${KEY_1}`, { method: 'PATCH', body })
}

/** Named arguments of the replace_api_key_allowlist call. */
function replaceArgs(): Record<string, unknown> {
  const call = serviceSupabase.rpc.mock.calls.find((c) => c[0] === 'replace_api_key_allowlist')
  expect(call).toBeDefined()
  return call![1] as Record<string, unknown>
}

beforeEach(() => {
  vi.clearAllMocks()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  getActiveCompanyIdMock.mockResolvedValue('company-1')
  requireWritePermissionMock.mockResolvedValue({ ok: true })
  listUserCompaniesForPickerMock.mockResolvedValue([{ company_id: 'company-1', name: 'Test AB', role: 'owner' }])
  setupServiceFrom()
  serviceSupabase.rpc.mockResolvedValue({ data: 1, error: null })
})

describe('PATCH /api/settings/api-keys/[id]', () => {
  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const res = await PATCH(patch({ unattended_commit_limit: 5000 }), params)
    expect(res.status).toBe(401)
  })

  it('asks for the second step when the database wants it before the change', async () => {
    setupFrom(
      { data: OWN_KEY },
      {
        error: {
          code: '42501',
          message: 'new row violates row-level security policy "api_keys_update_requires_mfa" for table "api_keys"',
        },
      },
    )
    const res = await PATCH(patch({ unattended_commit_limit: 5000 }), params)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(403)
    expect(body.error.code).toBe('AUTH_SECOND_STEP_REQUIRED')
  })

  it('sets a ceiling and scopes the update to the key\'s company and unrevoked keys', async () => {
    const { updateSpy, filters } = setupFrom({
      data: { id: KEY_1, user_id: 'user-2', company_id: 'company-1', unattended_commit_limit: 5000 },
    })
    const res = await PATCH(patch({ unattended_commit_limit: 5000 }), params)
    const { status, body } = await parseJsonResponse<{
      data: { unattended_commit_limit: number }
    }>(res)

    expect(status).toBe(200)
    expect(body.data.unattended_commit_limit).toBe(5000)
    expect(updateSpy).toHaveBeenCalledWith({ unattended_commit_limit: 5000 })
    // Tenant scoping is the whole security story of this route: without the
    // company_id filter, any authenticated user could raise any key's
    // authority by guessing an id.
    expect(filters).toContainEqual(['company_id', 'company-1'])
    expect(filters).toContainEqual(['id', KEY_1])
    expect(filters).toContainEqual(['revoked_at', null])
    // The limit alone never touches the allowlist.
    expect(serviceSupabase.from).not.toHaveBeenCalled()
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('accepts null to clear the ceiling', async () => {
    const { updateSpy } = setupFrom({
      data: { id: KEY_1, user_id: 'user-1', company_id: 'company-1', unattended_commit_limit: null },
    })
    const res = await PATCH(patch({ unattended_commit_limit: null }), params)
    expect(res.status).toBe(200)
    expect(updateSpy).toHaveBeenCalledWith({ unattended_commit_limit: null })
  })

  it('returns 404 for a colleague\'s key homed in another company, before any write', async () => {
    // Visible to an admin of that company, but not addressable from here:
    // neither the open company's key nor the caller's own.
    const { updateSpy } = setupFrom({ data: { id: KEY_1, user_id: 'user-2', company_id: OTHER } })
    const res = await PATCH(patch({ unattended_commit_limit: 5000 }), params)
    expect(res.status).toBe(404)
    expect(updateSpy).not.toHaveBeenCalled()
  })

  it('rejects zero, negatives and non-numbers with 400', async () => {
    setupFrom({ data: { id: KEY_1 } })
    for (const bad of [0, -1, '5000', {}]) {
      const res = await PATCH(patch({ unattended_commit_limit: bad }), params)
      expect(res.status).toBe(400)
    }
  })

  it('requires a field rather than treating an empty body as "clear it"', async () => {
    setupFrom({ data: { id: KEY_1 } })
    const res = await PATCH(patch({}), params)
    expect(res.status).toBe(400)
  })

  it('returns 404 when the key belongs to another company or is revoked', async () => {
    setupFrom({ data: null })
    const res = await PATCH(patch({ unattended_commit_limit: 5000 }), params)
    expect(res.status).toBe(404)
  })

  it('returns 500 when the update fails', async () => {
    setupFrom({ error: { message: 'boom' } })
    const res = await PATCH(patch({ unattended_commit_limit: 5000 }), params)
    expect(res.status).toBe(500)
  })

  describe('company_ids (per-key company allowlist)', () => {
    beforeEach(() => {
      getActiveCompanyIdMock.mockResolvedValue(ACTIVE)
      listUserCompaniesForPickerMock.mockResolvedValue(memberships)
    })

    it('returns 400 for an empty list rather than widening the key to unrestricted', async () => {
      setupFrom({ data: OWN_KEY })
      const res = await PATCH(patch({ company_ids: [] }), params)
      expect(res.status).toBe(400)
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('returns 400 for a non-uuid company id', async () => {
      setupFrom({ data: OWN_KEY })
      const res = await PATCH(patch({ company_ids: ['nope'] }), params)
      expect(res.status).toBe(400)
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('returns 403 FORBIDDEN for a company the caller is not a member of', async () => {
      setupFrom({ data: OWN_KEY })
      const res = await PATCH(patch({ company_ids: [ACTIVE, FOREIGN] }), params)
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { company_ids: string[] } } }>(res)
      expect(status).toBe(403)
      expect(body.error.code).toBe('FORBIDDEN')
      expect(body.error.details.company_ids).toEqual([FOREIGN])
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('returns 404 when the key is not this company\'s live key, before touching the allowlist', async () => {
      setupFrom({ data: null })
      const res = await PATCH(patch({ company_ids: [ACTIVE] }), params)
      expect(res.status).toBe(404)
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('returns 400 when the subset drops the company the key is listed under', async () => {
      setupFrom({ data: OWN_KEY })
      const res = await PATCH(patch({ company_ids: [OTHER] }), params)
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { reason: string } } }>(res)
      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.details.reason).toBe('key_company_required')
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('replaces the set for a strict subset through one RPC call', async () => {
      const { filters } = setupFrom({ data: OWN_KEY })
      const service = setupServiceFrom()
      const res = await PATCH(patch({ company_ids: [THIRD, ACTIVE] }), params)
      const { status, body } = await parseJsonResponse<{ data: { id: string; company_ids: string[] | null } }>(res)
      expect(status).toBe(200)
      expect(body.data).toEqual({ id: KEY_1, company_ids: [ACTIVE, THIRD], read_only_company_ids: null })

      // The key lookup reads the one live key by id (the session client's
      // policies apply), and the route addresses it only as the active
      // company's or the caller's own (see the 404 cases).
      expect(filters).toContainEqual(['id', KEY_1])
      expect(filters).toContainEqual(['revoked_at', null])

      // One transaction: delete-outside + insert-missing happen inside the
      // RPC, never as separate upsert and prune requests that could leave
      // the key at the union of the old and new sets.
      expect(serviceSupabase.rpc).toHaveBeenCalledTimes(1)
      expect(replaceArgs()).toEqual({
        p_api_key_id: KEY_1,
        p_company_ids: [ACTIVE, THIRD],
        p_read_only_company_ids: [],
      })
      // read_only_company_ids was omitted, so the current rows were read to
      // keep their levels; nothing is ever written around the RPC.
      expect(service.find('select')).toEqual(['company_id, access'])
      expect(writesAroundRpc(service.calls)).toEqual([])
    })

    it('clears every row for null (unrestricted)', async () => {
      setupFrom({ data: OWN_KEY })
      const service = setupServiceFrom()
      serviceSupabase.rpc.mockResolvedValue({ data: 0, error: null })
      const res = await PATCH(patch({ company_ids: null }), params)
      const { status, body } = await parseJsonResponse<{ data: { company_ids: string[] | null } }>(res)
      expect(status).toBe(200)
      expect(body.data.company_ids).toBeNull()
      expect(replaceArgs()).toEqual({ p_api_key_id: KEY_1, p_company_ids: null, p_read_only_company_ids: [] })
      expect(writesAroundRpc(service.calls)).toEqual([])
    })

    it('treats the full membership set like null: no rows kept', async () => {
      setupFrom({ data: OWN_KEY })
      serviceSupabase.rpc.mockResolvedValue({ data: 0, error: null })
      const res = await PATCH(patch({ company_ids: [THIRD, OTHER, ACTIVE] }), params)
      const { status, body } = await parseJsonResponse<{ data: { company_ids: string[] | null } }>(res)
      expect(status).toBe(200)
      expect(body.data.company_ids).toBeNull()
      expect(replaceArgs()).toEqual({ p_api_key_id: KEY_1, p_company_ids: null, p_read_only_company_ids: [] })
    })

    it('answers 500 when the RPC fails (the old set is untouched by construction)', async () => {
      setupFrom({ data: OWN_KEY })
      const service = setupServiceFrom()
      serviceSupabase.rpc.mockResolvedValue({ data: null, error: { message: 'boom', code: '42501' } })
      const res = await PATCH(patch({ company_ids: [ACTIVE] }), params)
      const { status, body } = await parseJsonResponse<{ error: { code: string }; data?: unknown }>(res)
      expect(status).toBe(500)
      expect(body.error.code).toBe('INTERNAL_ERROR')
      expect(body.data).toBeUndefined()
      // No fallback writes around the RPC: nothing to compensate.
      expect(writesAroundRpc(service.calls)).toEqual([])
    })

    it('updates both fields in one call', async () => {
      const { updateSpy } = setupFrom({ data: { ...OWN_KEY, unattended_commit_limit: 900 } })
      const res = await PATCH(patch({ unattended_commit_limit: 900, company_ids: [ACTIVE] }), params)
      const { status, body } = await parseJsonResponse<{ data: { id: string; unattended_commit_limit: number; company_ids: string[] | null } }>(res)
      expect(status).toBe(200)
      expect(body.data).toEqual({
        id: KEY_1,
        unattended_commit_limit: 900,
        company_ids: [ACTIVE],
        read_only_company_ids: null,
      })
      expect(updateSpy).toHaveBeenCalledWith({ unattended_commit_limit: 900 })
      expect(replaceArgs()).toEqual({ p_api_key_id: KEY_1, p_company_ids: [ACTIVE], p_read_only_company_ids: [] })
    })
  })

  describe('read_only_company_ids (per-company access level)', () => {
    beforeEach(() => {
      getActiveCompanyIdMock.mockResolvedValue(ACTIVE)
      listUserCompaniesForPickerMock.mockResolvedValue(memberships)
      serviceSupabase.rpc.mockResolvedValue({ data: 2, error: null })
    })

    it('sets the levels exactly when both fields are sent, without reading the current rows', async () => {
      setupFrom({ data: OWN_KEY })
      const service = setupServiceFrom()
      const res = await PATCH(patch({ company_ids: [OTHER, ACTIVE], read_only_company_ids: [OTHER] }), params)
      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)
      expect(status).toBe(200)
      expect(body.data).toEqual({ id: KEY_1, company_ids: [ACTIVE, OTHER], read_only_company_ids: [OTHER] })
      expect(replaceArgs()).toEqual({
        p_api_key_id: KEY_1,
        p_company_ids: [ACTIVE, OTHER],
        p_read_only_company_ids: [OTHER],
      })
      expect(service.calls).toEqual([])
    })

    it('keeps every company as a list when one is read-only, even when all are selected', async () => {
      setupFrom({ data: OWN_KEY })
      setupServiceFrom()
      const res = await PATCH(patch({ company_ids: null, read_only_company_ids: [THIRD] }), params)
      const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)
      expect(status).toBe(200)
      expect(body.data.company_ids).toEqual([ACTIVE, OTHER, THIRD])
      expect(replaceArgs()).toMatchObject({ p_company_ids: [ACTIVE, OTHER, THIRD], p_read_only_company_ids: [THIRD] })
    })

    it('keeps the current read-only companies that stay selected when the field is omitted', async () => {
      setupFrom({ data: OWN_KEY })
      setupServiceFrom({
        api_key_companies: {
          data: [
            { company_id: ACTIVE, access: 'write' },
            { company_id: OTHER, access: 'read' },
            { company_id: THIRD, access: 'read' },
          ],
        },
      })
      const res = await PATCH(patch({ company_ids: [ACTIVE, OTHER] }), params)
      expect(res.status).toBe(200)
      expect(replaceArgs()).toEqual({
        p_api_key_id: KEY_1,
        p_company_ids: [ACTIVE, OTHER],
        p_read_only_company_ids: [OTHER],
      })
    })

    it('never lifts a read-only level by widening to every company (company_ids null)', async () => {
      setupFrom({ data: OWN_KEY })
      setupServiceFrom({
        api_key_companies: {
          data: [
            { company_id: ACTIVE, access: 'write' },
            { company_id: OTHER, access: 'read' },
          ],
        },
      })
      const res = await PATCH(patch({ company_ids: null }), params)
      expect(res.status).toBe(200)
      expect(replaceArgs()).toEqual({
        p_api_key_id: KEY_1,
        p_company_ids: [ACTIVE, OTHER, THIRD],
        p_read_only_company_ids: [OTHER],
      })
    })

    it('changes only the levels when company_ids is omitted', async () => {
      setupFrom({ data: OWN_KEY })
      setupServiceFrom({
        api_key_companies: {
          data: [
            { company_id: ACTIVE, access: 'write' },
            { company_id: OTHER, access: 'read' },
          ],
        },
      })
      const res = await PATCH(patch({ read_only_company_ids: [] }), params)
      expect(res.status).toBe(200)
      expect(replaceArgs()).toEqual({
        p_api_key_id: KEY_1,
        p_company_ids: [ACTIVE, OTHER],
        p_read_only_company_ids: [],
      })
    })

    it('makes an unrestricted key read-only in one company by listing every company', async () => {
      setupFrom({ data: OWN_KEY })
      setupServiceFrom() // no rows: unrestricted today
      const res = await PATCH(patch({ read_only_company_ids: [OTHER] }), params)
      expect(res.status).toBe(200)
      expect(replaceArgs()).toEqual({
        p_api_key_id: KEY_1,
        p_company_ids: [ACTIVE, OTHER, THIRD],
        p_read_only_company_ids: [OTHER],
      })
    })

    it('returns 400 for a read-only company that is not selected', async () => {
      setupFrom({ data: OWN_KEY })
      setupServiceFrom()
      const res = await PATCH(patch({ company_ids: [ACTIVE], read_only_company_ids: [OTHER] }), params)
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { reason: string } } }>(res)
      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.details.reason).toBe('not_selected')
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('returns 403 for a read-only company the caller is not a member of, before any service read', async () => {
      setupFrom({ data: OWN_KEY })
      const res = await PATCH(patch({ read_only_company_ids: [FOREIGN] }), params)
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { field: string } } }>(res)
      expect(status).toBe(403)
      expect(body.error.details.field).toBe('read_only_company_ids')
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('returns 400 for a non-uuid read-only id', async () => {
      setupFrom({ data: OWN_KEY })
      const res = await PATCH(patch({ read_only_company_ids: ['nope'] }), params)
      expect(res.status).toBe(400)
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })
  })
  describe('only the key owner may change its companies (security finding on #3169)', () => {
    beforeEach(() => {
      getActiveCompanyIdMock.mockResolvedValue(ACTIVE)
      listUserCompaniesForPickerMock.mockResolvedValue(memberships)
      serviceSupabase.rpc.mockResolvedValue({ data: 0, error: null })
    })

    // A colleague's key in the same company: the session client can see it
    // (api_keys_select covers every member), but it is not the caller's.
    const colleaguesKey = { id: KEY_1, user_id: 'user-2', company_id: ACTIVE }

    it('refuses to make a colleague\'s restricted key unrestricted', async () => {
      setupFrom({ data: colleaguesKey })
      setupServiceFrom()
      const res = await PATCH(patch({ company_ids: null }), params)
      const { status, body } = await parseJsonResponse<{ error: { code: string; details: { reason: string } } }>(res)
      expect(status).toBe(403)
      expect(body.error.code).toBe('FORBIDDEN')
      expect(body.error.details.reason).toBe('owner_required')
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('refuses to lift a read-only level on a colleague\'s key', async () => {
      setupFrom({ data: colleaguesKey })
      setupServiceFrom()
      const res = await PATCH(patch({ read_only_company_ids: [] }), params)
      expect(res.status).toBe(403)
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('writes nothing, not even the limit, when a non-owner also sends company fields', async () => {
      const { updateSpy } = setupFrom({ data: colleaguesKey })
      setupServiceFrom()
      const res = await PATCH(patch({ unattended_commit_limit: 500, company_ids: [ACTIVE] }), params)
      expect(res.status).toBe(403)
      expect(updateSpy).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('still lets the owner edit the same key', async () => {
      setupFrom({ data: OWN_KEY })
      setupServiceFrom()
      const res = await PATCH(patch({ company_ids: null, read_only_company_ids: [] }), params)
      expect(res.status).toBe(200)
      expect(serviceSupabase.rpc).toHaveBeenCalledTimes(1)
    })
  })

  describe('the caller\'s own key homed in another company (byrå cockpit)', () => {
    beforeEach(() => {
      getActiveCompanyIdMock.mockResolvedValue(ACTIVE)
      listUserCompaniesForPickerMock.mockResolvedValue(memberships)
      serviceSupabase.rpc.mockResolvedValue({ data: 2, error: null })
    })

    // The cockpit lists a person's own connections across clients, so the
    // key the user edits may be homed in a company other than the open one.
    const ownKeyElsewhere = { id: KEY_1, user_id: 'user-1', company_id: OTHER }

    it('edits it anchored on its own company, not the active one', async () => {
      setupFrom({ data: ownKeyElsewhere })
      setupServiceFrom()
      const res = await PATCH(patch({ company_ids: [OTHER, THIRD] }), params)
      expect(res.status).toBe(200)
      expect(replaceArgs()).toEqual({
        p_api_key_id: KEY_1,
        p_company_ids: [OTHER, THIRD],
        p_read_only_company_ids: [],
      })
      expect(listUserCompaniesForPickerMock).toHaveBeenCalledWith(expect.anything(), 'user-1', {
        activeCompanyId: OTHER,
      })
    })

    it('keeps its own company in the set, whichever company is open', async () => {
      setupFrom({ data: ownKeyElsewhere })
      setupServiceFrom()
      const res = await PATCH(patch({ company_ids: [ACTIVE] }), params)
      const { status, body } = await parseJsonResponse<{
        error: { code: string; details: { reason: string; company_id: string } }
      }>(res)
      expect(status).toBe(400)
      expect(body.error.details.reason).toBe('key_company_required')
      expect(body.error.details.company_id).toBe(OTHER)
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('returns 404 for a key homed in a company the caller has left', async () => {
      setupFrom({ data: { id: KEY_1, user_id: 'user-1', company_id: FOREIGN } })
      setupServiceFrom()
      const res = await PATCH(patch({ company_ids: null }), params)
      expect(res.status).toBe(404)
      expect(serviceSupabase.from).not.toHaveBeenCalled()
      expect(serviceSupabase.rpc).not.toHaveBeenCalled()
    })

    it('sets the limit on it filtered on its own company', async () => {
      const { updateSpy, filters } = setupFrom({ data: { ...ownKeyElsewhere, unattended_commit_limit: 750 } })
      const res = await PATCH(patch({ unattended_commit_limit: 750 }), params)
      expect(res.status).toBe(200)
      expect(updateSpy).toHaveBeenCalledWith({ unattended_commit_limit: 750 })
      expect(filters).toContainEqual(['company_id', OTHER])
      expect(filters).not.toContainEqual(['company_id', ACTIVE])
    })
  })
})

describe('DELETE /api/settings/api-keys/[id]', () => {
  const revoke = () =>
    DELETE(createMockRequest(`/api/settings/api-keys/${KEY_1}`, { method: 'DELETE' }), params)

  it('returns 401 when not authenticated', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const res = await revoke()
    expect(res.status).toBe(401)
  })

  it('revokes the open company\'s key, filtered on that company and live keys', async () => {
    const { updateSpy, filters } = setupFrom({ data: { id: KEY_1, user_id: 'user-2', company_id: 'company-1' } })
    const res = await revoke()
    const { status, body } = await parseJsonResponse<{ success: boolean }>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(updateSpy).toHaveBeenCalledWith({ revoked_at: expect.any(String) })
    expect(filters).toContainEqual(['id', KEY_1])
    expect(filters).toContainEqual(['company_id', 'company-1'])
    expect(filters).toContainEqual(['revoked_at', null])
  })

  it('revokes the caller\'s own key homed in another company, filtered on that company (byrå cockpit)', async () => {
    const { updateSpy, filters } = setupFrom({ data: { id: KEY_1, user_id: 'user-1', company_id: OTHER } })
    const res = await revoke()
    expect(res.status).toBe(200)
    expect(updateSpy).toHaveBeenCalledWith({ revoked_at: expect.any(String) })
    expect(filters).toContainEqual(['company_id', OTHER])
  })

  it('leaves a colleague\'s key homed in another company untouched', async () => {
    const { updateSpy } = setupFrom({ data: { id: KEY_1, user_id: 'user-2', company_id: OTHER } })
    const res = await revoke()
    const { status, body } = await parseJsonResponse<{ success: boolean }>(res)
    // The answer a revoke of a missing or already revoked key always gave.
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(updateSpy).not.toHaveBeenCalled()
  })

  it('returns 500 when the key cannot be read', async () => {
    const { updateSpy } = setupFrom({ error: { message: 'boom' } })
    const res = await revoke()
    expect(res.status).toBe(500)
    expect(updateSpy).not.toHaveBeenCalled()
  })

  it('answers 403, not success, when the key company\'s policy changes no row', async () => {
    // The caller's own key homed in a company where they are not owner or
    // admin: the api_keys update policy refuses by updating nothing.
    const { updateSpy } = setupFrom({ data: { id: KEY_1, user_id: 'user-1', company_id: OTHER } }, { data: null })
    const res = await revoke()
    const { status, body } = await parseJsonResponse<{ success?: boolean }>(res)
    expect(updateSpy).toHaveBeenCalledWith({ revoked_at: expect.any(String) })
    expect(status).toBe(403)
    expect(body.success).toBeUndefined()
  })

  it('returns 500 when the revoke fails', async () => {
    setupFrom({ data: { id: KEY_1, user_id: 'user-1', company_id: 'company-1' } }, { error: { message: 'boom' } })
    const res = await revoke()
    expect(res.status).toBe(500)
  })
})

describe('POST /api/settings/api-keys/[id]/rotate', () => {
  const request = () => createMockRequest(`/api/settings/api-keys/${KEY_1}/rotate`, { method: 'POST' })
  const liveKey = { ...OWN_KEY, mode: 'test' }

  it('requires a session before looking up the key', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    expect((await ROTATE(request(), params)).status).toBe(401)
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('rejects viewers before using the service role', async () => {
    requireWritePermissionMock.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) })
    expect((await ROTATE(request(), params)).status).toBe(403)
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('returns 404 for invalid, unavailable and foreign keys', async () => {
    expect((await ROTATE(request(), { params: Promise.resolve({ id: 'invalid' }) })).status).toBe(404)
    setupFrom({ data: null })
    expect((await ROTATE(request(), params)).status).toBe(404)
    setupFrom({ data: { ...liveKey, company_id: FOREIGN, user_id: 'someone-else' } })
    expect((await ROTATE(request(), params)).status).toBe(404)
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['PT403', 'key_company_admin_required', 403],
    ['AK403', 'key_owner_required', 403],
    ['PT409', 'rotation_not_supported', 409],
    ['P0002', 'api_key_not_found', 404],
    ['23505', 'duplicate hash', 500],
  ])('maps %s (%s) to HTTP %s without returning a secret', async (code, message, status) => {
    getActiveCompanyIdMock.mockResolvedValue(ACTIVE)
    setupFrom({ data: liveKey })
    serviceSupabase.rpc.mockResolvedValue({ data: null, error: { code, message } })

    const response = await ROTATE(request(), params)
    expect(response.status).toBe(status)
    const body = await response.json()
    expect(body.data).toBeUndefined()
    if (status === 403 || status === 409) expect(body.error.details.reason).toBe(message)
  })

  it('returns the replacement secret once and disables caching', async () => {
    getActiveCompanyIdMock.mockResolvedValue(ACTIVE)
    setupFrom({ data: liveKey })
    const rotated = {
      id: 'new-id',
      name: 'Report key',
      scopes: ['reports:read'],
      mode: 'test',
      rate_limit_rpm: 31,
      unattended_commit_limit: 500,
      company_ids: [ACTIVE, OTHER],
      read_only_company_ids: [OTHER],
    }
    serviceSupabase.rpc.mockImplementation(async (_name, args) => ({
      data: { ...rotated, key_prefix: args.p_key_prefix },
      error: null,
    }))

    const response = await ROTATE(request(), params)
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = await response.json()
    expect(body.data).toMatchObject(rotated)
    expect(body.data.key).toMatch(/^gnubok_sk_test_/)
    const { hashApiKey } = await import('@/lib/auth/api-keys')
    expect(serviceSupabase.rpc).toHaveBeenCalledExactlyOnceWith('rotate_api_key', {
      p_old_id: KEY_1,
      p_actor: mockUser.id,
      p_key_hash: hashApiKey(body.data.key),
      p_key_prefix: body.data.key_prefix,
    })
    expect(body.data).not.toHaveProperty('key_hash')
  })
})
