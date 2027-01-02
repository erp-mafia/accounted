/**
 * Integration tests for the v1 wrapper.
 *
 * Mocks `validateApiKey` and `createServiceClientNoCookies` so we can exercise
 * the wrapper's auth / scope / company-membership / idempotency / dry-run
 * branches deterministically.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
const externalReportGuard=vi.hoisted(()=>vi.fn())
vi.mock('@/lib/import/sie-period-read',()=>({withSIEExternalReport:externalReportGuard}))

beforeAll(() => {
  // The wrapper's public-scope path now fails closed if these env vars are
  // missing; tests don't run against a real Supabase instance so we stub
  // values just to clear the guard.
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

// The wrapper's public-scope path calls @supabase/supabase-js#createClient
// directly to obtain an anon-key client (no service-role privilege).
// Stub it so tests don't need real SUPABASE env vars.
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return {
    ...actual,
    createClient: vi.fn().mockReturnValue({}),
  }
})

// Multi-user seat gate: mocked so the membership stub stays single-purpose;
// the gate's own logic is covered in lib/entitlements/__tests__/multi-user.test.ts.
const getMultiUserStateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>(
    '@/lib/entitlements/multi-user',
  )
  return {
    ...actual,
    getMultiUserState: (...args: unknown[]) => getMultiUserStateMock(...args),
  }
})

vi.mock('@/lib/api/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/idempotency')>(
    '@/lib/api/idempotency',
  )
  return {
    ...actual,
    claimIdempotencyKey: vi.fn(),
    checkIdempotencyKey: vi.fn(),
    storeIdempotencyResponse: vi.fn(),
  }
})

import {
  validateApiKey,
  createServiceClientNoCookies,
  KEY_UNREAD_ANSWER,
  RATE_LIMIT_RETRY_AFTER_SECONDS,
} from '@/lib/auth/api-keys'
import {
  claimIdempotencyKey,
  IdempotencyKeyInProgressError,
  storeIdempotencyResponse,
} from '@/lib/api/idempotency'
import { companyWriteRefusal, truncateIp, withApiV1 } from '../with-api-v1'
import { getTraceId } from '@/lib/observability/trace-context'
import { ok } from '../response'
import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { z } from 'zod'
import { registerEndpoint } from '../registry'

// withApiV1 reads each handler's scope from its endpoint definition, by
// operation id and method. These fixtures stand in for the route files the
// tests imitate, with the scopes those routes declare. Vitest isolates module
// state per test file, so the registrations stay in this file.
for (const [operation, method, path, scope] of [
  ['companies.list', 'GET', '/api/v1/companies', 'companies:read'],
  ['api-key.get', 'GET', '/api/v1/api-key', 'authenticated'],
  ['health.check', 'GET', '/api/v1/health', null],
  ['journal-entries.create', 'POST', '/api/v1/companies/:companyId/journal-entries', 'bookkeeping:write'],
  ['journal-entries.list', 'GET', '/api/v1/companies/:companyId/journal-entries', 'reports:read'],
  ['journal-entries.get', 'GET', '/api/v1/companies/:companyId/journal-entries/:id', 'reports:read'],
  ['accounts.get', 'GET', '/api/v1/companies/:companyId/accounts/:number', 'reports:read'],
] as const) {
  registerEndpoint({
    operation,
    method,
    path,
    summary: `${operation} (test fixture).`,
    description: 'Fixture registration for the wrapper tests.',
    useWhen: 'never: test fixture',
    doNotUseFor: 'anything outside this test file',
    pitfalls: [],
    example: { response: {} },
    scope,
    risk: method === 'GET' ? 'low' : 'medium',
    idempotent: method === 'GET',
    reversible: false,
    dryRunSupported: false,
    response: { success: z.object({}) },
  })
}

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockClaimIdempotency = claimIdempotencyKey as ReturnType<typeof vi.fn>
const mockStoreIdempotency = storeIdempotencyResponse as ReturnType<typeof vi.fn>

function makeSupabaseStub(membership: { company_id: string; role: string } | null) {
  return {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            is: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: membership, error: null }),
            }),
          }),
        }),
      }),
    }),
  }
}

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, init)
}

// Helper that wraps an empty params promise for non-dynamic routes.
function emptyParams() {
  return { params: Promise.resolve({}) }
}

// What Next.js 16 ACTUALLY passes to a STATIC route's handler: `{ params:
// undefined }` (app-route module: `params: context.params ? ... : undefined`).
// `emptyParams()` above is NOT what the runtime hands a static route, so it
// masked #781. Use this for the real static-route contract.
function staticRouteContext() {
  return { params: undefined } as unknown as { params: Promise<Record<string, never>> }
}

function companyParams(companyId: string) {
  return { params: Promise.resolve({ companyId }) }
}

beforeEach(() => {
  vi.clearAllMocks()
  externalReportGuard.mockImplementation((_s,_c,_op,read)=>read())
  mockServiceClient.mockReturnValue(makeSupabaseStub(null))
  getMultiUserStateMock.mockResolvedValue({ state: 'entitled', graceEndsAt: null })
})

describe('withApiV1: auth', () => {
  it('holds external reports before generating either JSON or a PDF',async()=>{
    mockValidate.mockResolvedValue({userId:'user-1',companyId:'c0ffee01-0000-4000-8000-000000000001',scopes:['reports:read'],mode:'live'})
    const supabase=makeSupabaseStub({company_id:'c0ffee01-0000-4000-8000-000000000001',role:'owner'})
    mockServiceClient.mockReturnValue(supabase)
    externalReportGuard.mockRejectedValue(Object.assign(new Error('SIE_IMPORT_HOLD'),{code:'CONFLICT'}))
    const generate=vi.fn()
    const handler=withApiV1<{params:Promise<{companyId:string}>}>('reports.balance-sheet.pdf',generate,{requireScope:'reports:read'})
    const response=await handler(makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/reports/balance-sheet/pdf',
      {headers:{Authorization:'Bearer gnubok_sk_x'}}),companyParams('c0ffee01-0000-4000-8000-000000000001'))
    expect(response.status).toBe(409)
    expect(generate).not.toHaveBeenCalled()
    expect(externalReportGuard).toHaveBeenCalledWith(supabase,'c0ffee01-0000-4000-8000-000000000001','reports.balance-sheet.pdf',expect.any(Function))
  })
  it('returns 401 when Authorization header is missing', async () => {
    const handler = withApiV1('companies.list', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(makeRequest('https://x.test/api/v1/companies'), emptyParams())
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error.code).toBe('UNAUTHORIZED')
    expect(body.error.request_id).toMatch(/^req_/)
  })

  it('returns 401 when validateApiKey rejects the token', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })

    const handler = withApiV1('companies.list', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies', {
        headers: { Authorization: 'Bearer gnubok_sk_invalid' },
      }),
      emptyParams(),
    )
    expect(res.status).toBe(401)
  })

  it('returns 429 when the underlying key is rate-limited', async () => {
    mockValidate.mockResolvedValue({ error: 'Rate limit exceeded', status: 429 })

    const handler = withApiV1('companies.list', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      emptyParams(),
    )
    expect(res.status).toBe(429)
    const body = await res.json()
    expect(body.error.code).toBe('RATE_LIMITED')
    // The published skill instructs agents to honor Retry-After on a 429.
    // Before this header existed that instruction pointed at nothing, so an
    // unattended client had to back off blindly.
    expect(res.headers.get('Retry-After')).toBe(String(RATE_LIMIT_RETRY_AFTER_SECONDS))
  })

  it('advertises the seconds left in the key window when the database answers them', async () => {
    mockValidate.mockResolvedValue({
      error: 'Rate limit exceeded',
      status: 429,
      rateLimit: { retryAfterSeconds: 12, limitPerMinute: 100, apiKeyId: 'key-1', userId: 'u1', companyId: 'c1' },
    })

    const handler = withApiV1('companies.list', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      emptyParams(),
    )
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('12')
  })

  it('does not advertise Retry-After on a non-throttle error', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })

    const handler = withApiV1('companies.list', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies', {
        headers: { Authorization: 'Bearer gnubok_sk_invalid' },
      }),
      emptyParams(),
    )
    expect(res.status).toBe(401)
    expect(res.headers.get('Retry-After')).toBeNull()
  })

  it('answers a key that could not be checked 503 with Retry-After, never 401, and runs nothing', async () => {
    mockValidate.mockResolvedValue({ error: 'The key could not be read', status: 503, code: 'TRANSIENT_ERROR', answer: KEY_UNREAD_ANSWER })

    const run = vi.fn()
    const res = await withApiV1('companies.list', run)(
      makeRequest('https://x.test/api/v1/companies', { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      emptyParams(),
    )
    expect(run).not.toHaveBeenCalled()
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('5')
    const { error } = await res.json()
    expect(error).toMatchObject({
      code: 'TRANSIENT_ERROR',
      message: KEY_UNREAD_ANSWER.messageSv,
      message_en: KEY_UNREAD_ANSWER.messageEn,
      recovery_hint: KEY_UNREAD_ANSWER.remediation.description,
    })
    expect(error).not.toHaveProperty('details')
  })
})

describe('withApiV1: scope', () => {
  it('returns 403 INSUFFICIENT_SCOPE when the key lacks the required scope', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      apiKeyId: 'ak_1',
      apiKeyName: 'test key',
      scopes: ['invoices:read'], // wrong scope
      mode: 'live',
    })

    const handler = withApiV1('companies.list', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      emptyParams(),
    )
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
    expect(body.error.details.required_scope).toBe('companies:read')
  })

  it('lets an authenticated-tier route through with a valid key that holds none of the catalogue scopes', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      apiKeyId: 'ak_1',
      apiKeyName: 'test key',
      scopes: [],
      mode: 'live',
      allowedCompanyIds: null,
      readOnlyCompanyIds: ['c0ffee09-0000-4000-8000-000000000009'],
    })
    let seen: { scopes: unknown; readOnlyCompanyIds: unknown } | undefined
    const handler = withApiV1('api-key.get', async (_req, ctx) => {
      seen = { scopes: ctx.scopes, readOnlyCompanyIds: ctx.readOnlyCompanyIds }
      return ok({ ok: true }, { requestId: ctx.requestId })
    })

    const res = await handler(
      makeRequest('https://x.test/api/v1/api-key', { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      staticRouteContext(),
    )
    expect(res.status).toBe(200)
    expect(seen).toEqual({ scopes: [], readOnlyCompanyIds: ['c0ffee09-0000-4000-8000-000000000009'] })
  })

  it('still requires a key on an authenticated-tier route (401, not the public anon downgrade)', async () => {
    const handler = withApiV1('api-key.get', async (_req, ctx) => ok({ ok: true }, { requestId: ctx.requestId }))
    const missing = await handler(makeRequest('https://x.test/api/v1/api-key'), staticRouteContext())
    expect(missing.status).toBe(401)

    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    const invalid = await handler(
      makeRequest('https://x.test/api/v1/api-key', { headers: { Authorization: 'Bearer gnubok_sk_bad' } }),
      staticRouteContext(),
    )
    expect(invalid.status).toBe(401)
  })

  it('returns 404 NOT_FOUND for unregistered endpoints (no leak)', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
    })

    const handler = withApiV1('mystery.endpoint', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/mystery', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      emptyParams(),
    )
    expect(res.status).toBe(404)
  })
})

describe('withApiV1: company membership', () => {
  it('returns 404 when the URL companyId is not a company the user belongs to', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
    })

    // No membership → null
    mockServiceClient.mockReturnValue(makeSupabaseStub(null))

    const handler = withApiV1(
      'companies.get',
      async (_req, ctx) => ok({ ok: true }, { requestId: ctx.requestId }),
      { requireScope: 'companies:read' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee03-0000-4000-8000-000000000003', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee03-0000-4000-8000-000000000003'),
    )
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('allows the request when the user has membership in the URL company', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
    })

    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    const handler = withApiV1(
      'companies.get',
      async (_req, ctx) => ok({ companyId: ctx.companyId }, { requestId: ctx.requestId }),
      { requireScope: 'companies:read' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.companyId).toBe('c0ffee01-0000-4000-8000-000000000001')
    // An authenticated answer carries the company's books: no client, proxy
    // or CDN may write it to disk.
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  it('takes the membership read with the key, and reads none of its own', async () => {
    const companyId = 'c0ffee01-0000-4000-8000-000000000001'
    const supabase = makeSupabaseStub(null)
    mockServiceClient.mockReturnValue(supabase)
    const key = { userId: 'user-1', companyId, scopes: ['companies:read'], mode: 'live', allowedCompanyIds: null }
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('companies.get', async (_req, ctx) => ok({ company: ctx.companyId }, { requestId: ctx.requestId }), {
      requireScope: 'companies:read',
    })
    const call = () =>
      handler(makeRequest(`https://x.test/api/v1/companies/${companyId}`, { headers: { Authorization: 'Bearer gnubok_sk_x' } }), companyParams(companyId))

    mockValidate.mockResolvedValue({ ...key, membership: { company_id: companyId, row: { role: 'owner', companies: null } } })
    expect((await call()).status).toBe(200)
    expect(mockValidate).toHaveBeenCalledWith('gnubok_sk_x', { membershipIn: companyId })
    expect(supabase.from).not.toHaveBeenCalled()

    mockValidate.mockResolvedValue({ ...key, membership: { company_id: companyId, row: null } })
    expect((await call()).status).toBe(404)
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('reads the membership after a body: who was taken out of the company during the upload is out', async () => {
    const companyId = 'c0ffee01-0000-4000-8000-000000000001'
    let member = true
    const membership = () => ({ company_id: companyId, row: member ? { role: 'owner', companies: null } : null })
    mockValidate.mockImplementation(async (_key: string, options?: { membershipIn?: string }) => ({
      userId: 'user-1',
      companyId,
      scopes: ['invoices:write'],
      mode: 'live',
      allowedCompanyIds: null,
      membership: options?.membershipIn ? membership() : undefined,
    }))
    mockServiceClient.mockImplementation(() => makeSupabaseStub(member ? { company_id: companyId, role: 'owner' } : null))
    mockClaimIdempotency.mockResolvedValue({ claim: { complete: vi.fn(), release: vi.fn() } })
    const handled = vi.fn(async () => NextResponse.json({ data: { id: 'inv-1' } }, { status: 201 }))
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('invoices.create', handled, { requireScope: 'invoices:write' })
    const upload = new ReadableStream({
      pull(controller) {
        member = false
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ customer_id: 'cust-1' })))
        controller.close()
      },
    }, { highWaterMark: 0 })

    const res = await handler(
      makeRequest(`https://x.test/api/v1/companies/${companyId}/invoices`, {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x', 'Idempotency-Key': 'key-1', 'Content-Type': 'application/json' },
        body: upload,
        duplex: 'half',
      } as RequestInit),
      companyParams(companyId),
    )

    expect(res.status).toBe(404)
    expect(handled).not.toHaveBeenCalled()
  })

  it('returns 404 (same shape as a non-member) for a member company outside the key allowlist', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
      allowedCompanyIds: ['c0ffee01-0000-4000-8000-000000000001'],
    })
    // The user IS a member of c0ffee02-0000-4000-8000-000000000002; the key was not issued for it.
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee02-0000-4000-8000-000000000002', role: 'owner' }))

    const handlerBody = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'companies.get',
      handlerBody,
      { requireScope: 'companies:read' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee02-0000-4000-8000-000000000002', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee02-0000-4000-8000-000000000002'),
    )
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.details).toEqual({ companyId: 'c0ffee02-0000-4000-8000-000000000002' })
    expect(handlerBody).not.toHaveBeenCalled()
    expect(getMultiUserStateMock).not.toHaveBeenCalled()
  })

  it('passes an allowlisted company through and exposes the allowlist on the context', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
      allowedCompanyIds: ['C0FFEE01-0000-4000-8000-000000000001'],
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'companies.get',
      async (_req, ctx) => ok({ allowed: ctx.allowedCompanyIds }, { requestId: ctx.requestId }),
      { requireScope: 'companies:read' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.allowed).toEqual(['C0FFEE01-0000-4000-8000-000000000001'])
  })

  it('exposes allowedCompanyIds null on the context for an unrestricted key', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
      allowedCompanyIds: null,
    })
    const handler = withApiV1('companies.list', async (_req, ctx) =>
      ok({ allowed: ctx.allowedCompanyIds }, { requestId: ctx.requestId }),
    )
    const res = await handler(
      makeRequest('https://x.test/api/v1/companies', { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      staticRouteContext(),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.allowed).toBeNull()
  })

  it('refuses a NON-OWNER membership in a frozen company with 403 (multi-user seat gate)', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'admin' }))
    getMultiUserStateMock.mockResolvedValue({ state: 'frozen', graceEndsAt: null })

    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'companies.get',
      async (_req, ctx) => ok({ ok: true }, { requestId: ctx.requestId }),
      { requireScope: 'companies:read' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.capability).toBe('multi_user')
  })

  it('OWNERS pass the seat gate without a state read; grace passes for non-owners', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))
    getMultiUserStateMock.mockResolvedValue({ state: 'frozen', graceEndsAt: null })

    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'companies.get',
      async (_req, ctx) => ok({ ok: true }, { requestId: ctx.requestId }),
      { requireScope: 'companies:read' },
    )
    const ownerRes = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(ownerRes.status).toBe(200)
    expect(getMultiUserStateMock).not.toHaveBeenCalled()

    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'member' }))
    getMultiUserStateMock.mockResolvedValue({
      state: 'grace',
      graceEndsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    })
    const graceRes = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(graceRes.status).toBe(200)
  })
})

describe('withApiV1: typed path ids that are not UUIDs', () => {
  // Seen 2026-10-21: a client sent the OpenAPI placeholder "string" as
  // companyId. Postgres refused it (22P02) inside the company gate, which
  // answered a logged 500 nine times in five minutes.
  const COMPANY = 'c0ffee01-0000-4000-8000-000000000001'
  const ENTRY = 'c0ffee0e-0000-4000-8000-00000000000e'

  function readerKey() {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY, scopes: ['reports:read'], mode: 'live' })
  }

  function get(path: string, params: Record<string, string>, operation = 'journal-entries.get') {
    const handlerBody = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      ok({ reached: true }, { requestId: ctx.requestId }),
    )
    const handler = withApiV1<{ params: Promise<Record<string, string>> }>(operation, handlerBody)
    const call = handler(
      makeRequest(`https://x.test/api/v1/companies/${path}`, { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      { params: Promise.resolve(params) },
    )
    return { call, handlerBody }
  }

  it('answers a malformed companyId with 400 VALIDATION_ERROR naming it, without a database read or an error log', async () => {
    readerKey()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { call, handlerBody } = get('string/journal-entries', { companyId: 'string' }, 'journal-entries.list')
      const res = await call
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.request_id).toMatch(/^req_/)
      const issue = {
        field: 'companyId',
        message:
          'companyId must be a company id: a UUID or a cmp_ handle. "string" is neither. GET /api/v1/companies lists the companies this key reaches.',
      }
      // The flat field/message the routes' own id checks answer, and the issues list.
      expect(body.error.details).toEqual({ ...issue, issues: [issue] })
      expect(handlerBody).not.toHaveBeenCalled()
      expect(mockServiceClient).not.toHaveBeenCalled()
      expect(errorLog).not.toHaveBeenCalled()
    } finally {
      errorLog.mockRestore()
    }
  })

  it('refuses a malformed resource id after the company gate, before the handler', async () => {
    readerKey()
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: COMPANY, role: 'owner' }))
    const { call, handlerBody } = get(`${COMPANY}/journal-entries/A-12`, { companyId: COMPANY, id: 'A-12' })
    const res = await call
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    const issue = { field: 'id', message: 'id must be a journal entry id: a UUID or a je_ handle. "A-12" is neither.' }
    expect(body.error.details).toEqual({ ...issue, issues: [issue] })
    expect(handlerBody).not.toHaveBeenCalled()
  })

  it('keeps the 404 for a company the key cannot see, even when the resource id is malformed', async () => {
    readerKey()
    mockServiceClient.mockReturnValue(makeSupabaseStub(null))
    const { call, handlerBody } = get(`${COMPANY}/journal-entries/A-12`, { companyId: COMPANY, id: 'A-12' })
    const res = await call
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('NOT_FOUND')
    expect(handlerBody).not.toHaveBeenCalled()
  })

  it('passes well-formed ids, upper-case UUIDs, and path parameters that are not typed ids', async () => {
    readerKey()
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: COMPANY, role: 'owner' }))
    const entry = get(`${COMPANY}/journal-entries/${ENTRY.toUpperCase()}`, { companyId: COMPANY, id: ENTRY.toUpperCase() })
    expect((await entry.call).status).toBe(200)
    expect(entry.handlerBody).toHaveBeenCalledTimes(1)

    // accounts/:number is an account number, not a uuid column.
    const account = get(`${COMPANY}/accounts/1930`, { companyId: COMPANY, number: '1930' }, 'accounts.get')
    expect((await account.call).status).toBe(200)
    expect(account.handlerBody).toHaveBeenCalledTimes(1)
  })

  it('caps the echoed value', async () => {
    readerKey()
    const long = 'x'.repeat(200)
    const { call } = get(`${long}/journal-entries`, { companyId: long }, 'journal-entries.list')
    const body = await (await call).json()
    expect(body.error.details.issues[0].message).toContain(`"${'x'.repeat(64)}..."`)
    expect(body.error.details.issues[0].message).not.toContain('x'.repeat(65))
  })
})

describe('withApiV1: static (non-dynamic) route params', () => {
  // Regression for #781: GET /api/v1/companies is the only authenticated
  // static route. Next.js 16 hands it `{ params: undefined }`. The wrapper
  // must not null-deref on `params.params` after auth succeeds.
  it('does not 500 when Next passes { params: undefined } for a static route', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: undefined,
      scopes: ['companies:read'],
      mode: 'live',
    })

    let observedCompanyId: string | undefined = 'sentinel'
    let handlerCalled = false
    const handler = withApiV1('companies.list', async (_req, ctx) => {
      handlerCalled = true
      observedCompanyId = ctx.companyId
      return ok({ ok: true }, { requestId: ctx.requestId })
    })

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      staticRouteContext(),
    )

    expect(res.status).toBe(200)
    expect(handlerCalled).toBe(true)
    expect(observedCompanyId).toBeUndefined()
  })
})

describe('withApiV1: idempotency', () => {
  it('replays a cached response when the idempotency key matches', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['invoices:write'],
      mode: 'live',
    })

    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    mockClaimIdempotency.mockResolvedValue({
      replay: { status: 'success', body: { data: { id: 'inv-cached' } } },
    })

    const handler = withApiV1(
      'invoices.create',
      async () => {
        return NextResponse.json({ data: { id: 'inv-fresh' } }, { status: 201 })
      },
      { requireScope: 'invoices:write' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer gnubok_sk_x',
          'Idempotency-Key': 'key-1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ customer_id: 'cust-1' }),
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.headers.get('Idempotent-Replayed')).toBe('true')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(body.data.id).toBe('inv-cached')
  })


  it('honors the require-idempotency-key option', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['invoices:write'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    const handler = withApiV1(
      'invoices.create',
      async (_req, ctx) => ok({ ok: true }, { requestId: ctx.requestId }),
      { requireScope: 'invoices:write', requireIdempotencyKey: true },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })

  it('hashes a cloned body and leaves the original readable by the handler', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['invoices:write'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))
    mockClaimIdempotency.mockResolvedValue({ claim: { complete: vi.fn(), release: vi.fn() } })
    let observedBody: unknown

    const handler = withApiV1(
      'invoices.create',
      async (request, ctx) => {
        observedBody = await request.json()
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'invoices:write' },
    )
    const requestBody = { customer_id: 'cust-1', additional_cc: ['copy@example.test'] }

    const response = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer gnubok_sk_x',
          'Idempotency-Key': 'key-body-readable',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(response.status).toBe(200)
    expect(observedBody).toEqual(requestBody)
    expect(mockClaimIdempotency).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scope: 'api_route',
      key: 'key-body-readable',
      requestHash: expect.any(String),
    })
  })
})

describe('withApiV1: Idempotency-Key claim', () => {
  function keyedPost(key = 'key-claim') {
    return makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gnubok_sk_x',
        'Idempotency-Key': key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ customer_id: 'cust-1' }),
    })
  }

  function heldClaim() {
    const claim = { complete: vi.fn(), release: vi.fn() }
    mockClaimIdempotency.mockResolvedValue({ claim })
    return claim
  }

  beforeEach(() => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: 'c0ffee01-0000-4000-8000-000000000001', scopes: ['invoices:write'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))
  })

  type CompanyRoute = { params: Promise<{ companyId: string }> }
  const route = (respond: () => Response | Promise<Response>) =>
    withApiV1<CompanyRoute>('invoices.create', async () => respond(), { requireScope: 'invoices:write' })

  it('answers 409 IDEMPOTENCY_KEY_IN_PROGRESS with Retry-After while the first call runs, and runs nothing', async () => {
    mockClaimIdempotency.mockRejectedValue(new IdempotencyKeyInProgressError('key-claim'))
    const handler = vi.fn(async () => NextResponse.json({ data: { id: 'inv-2' } }, { status: 201 }))

    const res = await withApiV1<CompanyRoute>('invoices.create', handler, { requireScope: 'invoices:write' })(
      keyedPost(),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(409)
    expect(res.headers.get('Retry-After')).toBe('2')
    const body = await res.json()
    expect(body.error.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS')
    expect(body.error.details).toEqual({ key: 'key-claim' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('stores a success and a returned 4xx under the claim', async () => {
    const created = heldClaim()
    await route(() => NextResponse.json({ data: { id: 'inv-1' } }, { status: 201 }))(keyedPost(), companyParams('c0ffee01-0000-4000-8000-000000000001'))
    expect(created.complete).toHaveBeenCalledWith('success', { data: { id: 'inv-1' } })
    expect(created.release).not.toHaveBeenCalled()

    const refused = heldClaim()
    await route(() => NextResponse.json({ error: { code: 'VALIDATION_ERROR' } }, { status: 400 }))(
      keyedPost(),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(refused.complete).toHaveBeenCalledWith('error', { error: { code: 'VALIDATION_ERROR' } })
  })

  it('releases the claim on a 5xx, a 429 and a thrown failure, so a retry runs again', async () => {
    const serverError = heldClaim()
    await route(() => NextResponse.json({ error: { code: 'INTERNAL_ERROR' } }, { status: 500 }))(
      keyedPost(),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(serverError.release).toHaveBeenCalledTimes(1)
    expect(serverError.complete).not.toHaveBeenCalled()

    const throttled = heldClaim()
    await route(() => NextResponse.json({ error: { code: 'RATE_LIMITED' } }, { status: 429 }))(
      keyedPost(),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(throttled.release).toHaveBeenCalledTimes(1)

    const thrown = heldClaim()
    const res = await route(() => {
      throw new Error('boom')
    })(keyedPost(), companyParams('c0ffee01-0000-4000-8000-000000000001'))
    expect(res.status).toBe(500)
    expect(thrown.release).toHaveBeenCalledTimes(1)
    expect(thrown.complete).not.toHaveBeenCalled()
  })

  // Given back, the key let the client's own retry book the same thing again.
  it('keeps the claim when what was thrown says a verifikat is posted, so a retry is answered and books nothing', async () => {
    const posted = heldClaim()
    const res = await route(() => {
      throw new BookkeepingDatabaseError('fetch_committed_entry', 'fetch failed', undefined, 'je-1', 'A7')
    })(keyedPost(), companyParams('c0ffee01-0000-4000-8000-000000000001'))

    expect(res.status).toBe(409)
    expect(posted.release).not.toHaveBeenCalled()
    expect(posted.complete).toHaveBeenCalledWith('error', await res.json())
    expect(posted.complete.mock.calls[0][1]).toMatchObject({
      error: { code: 'VOUCHER_POSTED_THEN_FAILED', details: { journal_entry_id: 'je-1', voucher: 'A7' } },
    })
  })

  it('answers 500 and runs nothing when claiming the key throws', async () => {
    mockClaimIdempotency.mockRejectedValue(new Error('unexpected claim failure'))
    const handler = vi.fn(async () => NextResponse.json({ data: {} }, { status: 201 }))
    const res = await withApiV1<CompanyRoute>('invoices.create', handler, { requireScope: 'invoices:write' })(
      keyedPost(),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(res.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('withApiV1: dry-run', () => {
  it('threads dry_run=true from query string into context', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['invoices:write'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    let observedDryRun: boolean | null = null
    const handler = withApiV1(
      'invoices.create',
      async (_req, ctx) => {
        observedDryRun = ctx.dryRun
        return ok({ ok: true }, { requestId: ctx.requestId, dryRun: ctx.dryRun })
      },
      { requireScope: 'invoices:write' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices?dry_run=true', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer gnubok_sk_x',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(observedDryRun).toBe(true)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
  })

  it('threads X-Dry-Run header into context', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['invoices:write'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    let observedDryRun: boolean | null = null
    const handler = withApiV1(
      'invoices.create',
      async (_req, ctx) => {
        observedDryRun = ctx.dryRun
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'invoices:write' },
    )

    await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer gnubok_sk_x',
          'X-Dry-Run': 'true',
          'Content-Type': 'application/json',
        },
        body: '{}',
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(observedDryRun).toBe(true)
  })
})

describe('withApiV1: test mode', () => {
  it('blocks a test-key write on a non-simulatable endpoint (403 TEST_KEY_WRITE_BLOCKED)', async () => {
    // No route modules are imported here, so the endpoint registry is empty →
    // getEndpointByConcretePath returns undefined → the wrapper must refuse the
    // write rather than let a test key mutate real data.
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['invoices:write'],
      mode: 'test',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    let handlerCalled = false
    const handler = withApiV1(
      'invoices.create',
      async (_req, ctx) => {
        handlerCalled = true
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'invoices:write' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x', 'Content-Type': 'application/json' },
        body: '{}',
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('TEST_KEY_WRITE_BLOCKED')
    expect(handlerCalled).toBe(false)
  })

  it('allows a test-key READ unchanged: no forced dry-run, real data, X-Gnubok-Mode header', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['companies:read'],
      mode: 'test',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))

    let observedDryRun: boolean | null = null
    const handler = withApiV1(
      'companies.get',
      async (_req, ctx) => {
        observedDryRun = ctx.dryRun
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'companies:read' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(200)
    expect(observedDryRun).toBe(false)
    expect(res.headers.get('X-Gnubok-Mode')).toBe('test')
  })
})

describe('withApiV1: public endpoints', () => {
  it('invokes the handler without authentication for /api/v1/health', async () => {
    let observedUserId: string | null = null
    const handler = withApiV1('health.check', async (_req, ctx) => {
      observedUserId = ctx.userId
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })

    const res = await handler(makeRequest('https://x.test/api/v1/health'), emptyParams())
    expect(res.status).toBe(200)
    expect(observedUserId).toBe('anonymous')
  })

  it('opportunistically attributes a valid Bearer token on a public route', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['companies:read'],
      mode: 'live',
    })

    let observedUserId: string | null = null
    let observedApiKeyId: string | undefined
    const handler = withApiV1('health.check', async (_req, ctx) => {
      observedUserId = ctx.userId
      observedApiKeyId = ctx.apiKeyId
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })

    const res = await handler(
      makeRequest('https://x.test/api/v1/health', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      emptyParams(),
    )

    expect(res.status).toBe(200)
    expect(observedUserId).toBe('user-1')
    expect(observedApiKeyId).toBe('ak_1')
  })

  it('silently downgrades an invalid Bearer token to anon on a public route', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })

    let observedUserId: string | null = null
    const handler = withApiV1('health.check', async (_req, ctx) => {
      observedUserId = ctx.userId
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })

    const res = await handler(
      makeRequest('https://x.test/api/v1/health', {
        headers: { Authorization: 'Bearer gnubok_sk_invalid' },
      }),
      emptyParams(),
    )

    expect(res.status).toBe(200)
    expect(observedUserId).toBe('anonymous')
  })
})

describe('withApiV1: stable headers', () => {
  it('always stamps X-Request-Id and Gnubok-Version', async () => {
    const handler = withApiV1('health.check', async (_req, ctx) =>
      ok({ status: 'ok' }, { requestId: ctx.requestId }),
    )

    const res = await handler(makeRequest('https://x.test/api/v1/health'), emptyParams())
    expect(res.headers.get('X-Request-Id')).toMatch(/^req_/)
    expect(res.headers.get('Gnubok-Version')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

describe('truncateIp: privacy-preserving IP logging', () => {
  it('truncates IPv4 to /24', () => {
    expect(truncateIp('203.0.113.42')).toBe('203.0.113.0/24')
  })

  it('truncates IPv6 to /48', () => {
    expect(truncateIp('2001:db8:abcd:1234::1')).toBe('2001:db8:abcd::/48')
  })

  it('returns undefined for an empty IP', () => {
    expect(truncateIp(undefined)).toBeUndefined()
    expect(truncateIp('')).toBeUndefined()
  })

  it('returns undefined for malformed input rather than leaking it raw', () => {
    expect(truncateIp('not-an-ip')).toBeUndefined()
  })

  it('rejects IPv4 with out-of-range octets to avoid pseudo-IPs in audit logs', () => {
    expect(truncateIp('999.999.999.999')).toBeUndefined()
    expect(truncateIp('256.0.0.1')).toBeUndefined()
    expect(truncateIp('192.168.1.300')).toBeUndefined()
  })

  it('accepts edge IPv4 octets (0 and 255)', () => {
    expect(truncateIp('0.0.0.0')).toBe('0.0.0.0/24')
    expect(truncateIp('255.255.255.255')).toBe('255.255.255.0/24')
  })
})

// Suppress unused-import warning: we re-export to keep the type chain visible.
void mockStoreIdempotency

describe('withApiV1: read-only role gate (viewer)', () => {
  // The v1 surface runs as the service role, so RLS never sees the viewer.
  // This wrapper is the only place the read-only role is enforced for API
  // keys; the DB triggers that block viewer writes apply to cookie sessions.
  function viewerKey(scopes: string[]) {
    mockValidate.mockResolvedValue({
      userId: 'user-viewer',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes,
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'viewer' }))
  }

  it('refuses a viewer key on POST journal-entries with 403 ROLE_READ_ONLY before the handler runs', async () => {
    viewerKey(['bookkeeping:write'])
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      ok({ id: 'je-1' }, { requestId: ctx.requestId }),
    )
    // No requireScope override: the real catalogue entry for the route is what
    // classifies the request ('POST .../journal-entries' -> bookkeeping:write).
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'journal-entries.create',
      handlerSpy,
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x', 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'x', lines: [] }),
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.code).toBe('ROLE_READ_ONLY')
    expect(body.error.details.role).toBe('viewer')
    expect(body.error.details.required_scope).toBe('bookkeeping:write')
    // The sentence every door answers (readOnlyRefusal).
    expect(body.error.message).toBe('Du har bara läsbehörighet i det här företaget.')
    expect(body.error.request_id).toMatch(/^req_/)
    expect(handlerSpy).not.toHaveBeenCalled()
    // Refused before the seat gate: no extra read for a refused write.
    expect(getMultiUserStateMock).not.toHaveBeenCalled()
  })

  it('refuses a viewer even when the write is a dry-run (nothing to simulate for a read-only role)', async () => {
    viewerKey(['invoices:write'])
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'invoices.create',
      handlerSpy,
      { requireScope: 'invoices:write' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/invoices?dry_run=true', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.details.code).toBe('ROLE_READ_ONLY')
    expect(handlerSpy).not.toHaveBeenCalled()
  })

  it('refuses a viewer on a GET whose scope is an elevated grant (webhooks:manage)', async () => {
    viewerKey(['webhooks:manage'])
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      ok({ webhooks: [] }, { requestId: ctx.requestId }),
    )
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'webhooks.list',
      handlerSpy,
      { requireScope: 'webhooks:manage' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/webhooks', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.details.code).toBe('ROLE_READ_ONLY')
    expect(body.error.details.required_scope).toBe('webhooks:manage')
    expect(handlerSpy).not.toHaveBeenCalled()
  })

  it('leaves a viewer GET on a :read scope untouched (200, seat gate still consulted)', async () => {
    viewerKey(['reports:read'])
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'journal-entries.list',
      async (_req, ctx) => ok({ entries: [], companyId: ctx.companyId }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.companyId).toBe('c0ffee01-0000-4000-8000-000000000001')
    // A viewer is a non-owner: the dormant-seat logic still runs for reads.
    expect(getMultiUserStateMock).toHaveBeenCalledTimes(1)
  })

  it('still applies the seat gate to a viewer read in a frozen company', async () => {
    viewerKey(['reports:read'])
    getMultiUserStateMock.mockResolvedValue({ state: 'frozen', graceEndsAt: null })
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'journal-entries.list',
      async (_req, ctx) => ok({ entries: [] }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.details.capability).toBe('multi_user')
    expect(body.error.details.code).toBeUndefined()
  })

  it.each(['member', 'admin', 'owner'])('lets a %s key through the role gate on POST journal-entries', async (role) => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['bookkeeping:write'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role }))
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      NextResponse.json({ data: { id: 'je-1', requestId: ctx.requestId } }, { status: 201 }),
    )
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'journal-entries.create',
      handlerSpy,
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x', 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'x', lines: [] }),
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(201)
    expect(handlerSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps the non-member answer unchanged: 404, no role information leaks', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-outsider',
      companyId: 'c0ffee02-0000-4000-8000-000000000002',
      scopes: ['bookkeeping:write'],
      mode: 'live',
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub(null))
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'journal-entries.create',
      async (_req, ctx) => ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.details.role).toBeUndefined()
  })
})

describe('withApiV1: invoicing-only role (invoicer)', () => {
  // The key may hold any scope: an invoicer membership reaches customers,
  // invoices and articles only, read or write (lib/auth/invoicer-role.ts).
  const COMPANY = 'c0ffee01-0000-4000-8000-000000000001'
  function invoicerKey(scopes: string[]) {
    mockValidate.mockResolvedValue({ userId: 'user-invoicer', companyId: COMPANY, scopes, mode: 'live' })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: COMPANY, role: 'invoicer' }))
  }

  it.each([
    ['payroll:read', 'salary-runs.list'],
    ['reports:read', 'journal-entries.list'],
    ['transactions:read', 'transactions.list'],
    ['documents:read', 'documents.list'],
    ['events:read', 'events.list'],
    ['webhooks:manage', 'webhooks.list'],
    ['operations:read', 'operations.get'],
  ] as const)('refuses a read on %s with 403 ROLE_SCOPE_LIMITED before the handler runs', async (scope, operation) => {
    invoicerKey([scope])
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) => ok({}, { requestId: ctx.requestId }))
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(operation, handlerSpy, { requireScope: scope })

    const res = await handler(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY}/anything`, { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      companyParams(COMPANY),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.details.code).toBe('ROLE_SCOPE_LIMITED')
    expect(body.error.details.role).toBe('invoicer')
    expect(body.error.details.required_scope).toBe(scope)
    expect(handlerSpy).not.toHaveBeenCalled()
  })

  it('lets an invoicer read and write invoices', async () => {
    invoicerKey(['invoices:read', 'invoices:write'])
    const read = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'invoices.list',
      async (_req, ctx) => ok({ invoices: [] }, { requestId: ctx.requestId }),
      { requireScope: 'invoices:read' },
    )
    const res = await read(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY}/invoices`, { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      companyParams(COMPANY),
    )
    expect(res.status).toBe(200)
  })
})

describe('withApiV1: what the byrå limits (connection_limits)', () => {
  const COMPANY = 'c0ffee01-0000-4000-8000-000000000001'
  function limitedKey(over: Record<string, unknown>) {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY,
      scopes: ['bookkeeping:write', 'reports:read'],
      mode: 'live',
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      ...over,
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: COMPANY, role: 'owner' }))
  }
  const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) => ok({ id: 'je-1' }, { requestId: ctx.requestId }))
  const post = withApiV1<{ params: Promise<{ companyId: string }> }>('journal-entries.create', handlerSpy)
  const list = withApiV1<{ params: Promise<{ companyId: string }> }>('journal-entries.list', handlerSpy)
  const write = () =>
    post(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY}/journal-entries`, {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x', 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'x', lines: [] }),
      }),
      companyParams(COMPANY),
    )
  const read = () =>
    list(makeRequest(`https://x.test/api/v1/companies/${COMPANY}/journal-entries`, { headers: { Authorization: 'Bearer gnubok_sk_x' } }), companyParams(COMPANY))

  beforeEach(() => {
    handlerSpy.mockClear()
  })

  it.each([
    ['propose', 'CONNECTION_LIMIT_PROPOSE'],
    ['never', 'CONNECTION_LIMIT_NEVER'],
  ])('%s: refuses a write that acts at once, before the handler runs, and still reads', async (level, code) => {
    limitedKey({ connectionLimits: new Map([[COMPANY, { 'bookkeeping.write': level }]]) })
    const res = await write()
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe(code)
    expect(handlerSpy).not.toHaveBeenCalled()
    expect((await read()).status).toBe(200)
  })

  it('answers a paused company by what happened, read or write, not as an unknown one', async () => {
    limitedKey({ allowedCompanyIds: [], pausedCompanyIds: [COMPANY] })
    for (const res of [await read(), await write()]) {
      expect(res.status).toBe(403)
      expect((await res.json()).error.code).toBe('CONNECTION_PAUSED')
    }
    expect(handlerSpy).not.toHaveBeenCalled()
  })

  it('leaves a company without limits, and a permission that has none, as they were', async () => {
    limitedKey({ connectionLimits: new Map([[COMPANY, { invoicing: 'never' }]]) })
    expect((await (await write()).json()).error?.code ?? '').not.toMatch(/^CONNECTION_/)
    limitedKey({ connectionLimits: new Map([['c0ffee02-0000-4000-8000-000000000002', { 'bookkeeping.write': 'never' }]]) })
    expect((await (await write()).json()).error?.code ?? '').not.toMatch(/^CONNECTION_/)
  })
})

describe('withApiV1: read-only company access (per-company access level)', () => {
  // A key can reach a company yet be limited to reading there
  // (api_key_companies.access = 'read'). Same write test as the viewer gate,
  // independent of the role: an owner's key is refused too.
  function ownerKeyReadOnlyIn(readOnlyCompanyIds: string[], scopes: string[]) {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes,
      mode: 'live',
      allowedCompanyIds: ['c0ffee01-0000-4000-8000-000000000001', 'c0ffee02-0000-4000-8000-000000000002'],
      readOnlyCompanyIds,
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))
  }

  it('refuses a write in a read-only company with 403 CONNECTION_READ_ONLY before the handler runs', async () => {
    ownerKeyReadOnlyIn(['c0ffee01-0000-4000-8000-000000000001'], ['bookkeeping:write'])
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      ok({ id: 'je-1' }, { requestId: ctx.requestId }),
    )
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('journal-entries.create', handlerSpy)

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x', 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'x', lines: [] }),
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.code).toBe('CONNECTION_READ_ONLY')
    expect(body.error.details.required_scope).toBe('bookkeeping:write')
    expect(handlerSpy).not.toHaveBeenCalled()
  })

  it('refuses an elevated GET (webhooks:manage) in a read-only company, compared case-insensitively', async () => {
    ownerKeyReadOnlyIn(['C0FFEE01-0000-4000-8000-000000000001'], ['webhooks:manage'])
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      ok({ webhooks: [] }, { requestId: ctx.requestId }),
    )
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('webhooks.list', handlerSpy, {
      requireScope: 'webhooks:manage',
    })

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/webhooks', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('CONNECTION_READ_ONLY')
    expect(handlerSpy).not.toHaveBeenCalled()
  })

  it('lets reads through in a read-only company', async () => {
    ownerKeyReadOnlyIn(['c0ffee01-0000-4000-8000-000000000001'], ['reports:read'])
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('journal-entries.list', async (_req, ctx) =>
      ok({ entries: [], companyId: ctx.companyId }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(200)
  })

  it('lets writes through in a company the key is not read-only in', async () => {
    ownerKeyReadOnlyIn(['c0ffee02-0000-4000-8000-000000000002'], ['bookkeeping:write'])
    const handlerSpy = vi.fn(async (_req: Request, ctx: { requestId: string }) =>
      NextResponse.json({ data: { id: 'je-1', requestId: ctx.requestId } }, { status: 201 }),
    )
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('journal-entries.create', handlerSpy)

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x', 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'x', lines: [] }),
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(201)
    expect(handlerSpy).toHaveBeenCalledTimes(1)
  })

  it('answers a viewer in a read-only company with the role refusal, which names the real fix', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-viewer',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['bookkeeping:write'],
      mode: 'live',
      allowedCompanyIds: ['c0ffee01-0000-4000-8000-000000000001'],
      readOnlyCompanyIds: ['c0ffee01-0000-4000-8000-000000000001'],
    })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'viewer' }))
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>('journal-entries.create', async (_req, ctx) =>
      ok({ ok: true }, { requestId: ctx.requestId }),
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/journal-entries', {
        method: 'POST',
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )

    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('ROLE_READ_ONLY')
  })
})

describe('withApiV1: ctx.checkCompanyAccess (company resolved from a resource row)', () => {
  // Company-less routes (/operations/:id, /webhook-deliveries/:id/retry)
  // resolve the company from a row and must get the exact gate a URL
  // companyId gets. These pin that the context method IS that gate.
  function idParams(id: string) {
    return { params: Promise.resolve({ id }) }
  }

  function resourceRoute(method: 'GET' | 'POST', notFoundDetails?: Record<string, unknown>) {
    const reached = vi.fn()
    const handler = withApiV1<{ params: Promise<{ id: string }> }>(
      method === 'GET' ? 'operations.get' : 'webhook_deliveries.retry',
      async (_req, ctx) => {
        const denied = await ctx.checkCompanyAccess(
          'c0ffee02-0000-4000-8000-000000000002',
          notFoundDetails ? { notFoundDetails } : undefined,
        )
        if (denied) return denied
        reached()
        return ok({ reached: true }, { requestId: ctx.requestId })
      },
      { requireScope: method === 'GET' ? 'operations:read' : 'webhooks:manage' },
    )
    const call = () =>
      handler(
        makeRequest(
          method === 'GET'
            ? 'https://x.test/api/v1/operations/op-1'
            : 'https://x.test/api/v1/webhook-deliveries/op-1/retry',
          { method, headers: { Authorization: 'Bearer gnubok_sk_x' } },
        ),
        idParams('op-1'),
      )
    return { call, reached }
  }

  function key(extra: Record<string, unknown>) {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['operations:read', 'webhooks:manage'],
      mode: 'live',
      ...extra,
    })
  }

  it('answers NOT_FOUND with only the route-given details for a member company outside the allowlist', async () => {
    key({ allowedCompanyIds: ['c0ffee01-0000-4000-8000-000000000001'], readOnlyCompanyIds: null })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee02-0000-4000-8000-000000000002', role: 'owner' }))
    const { call, reached } = resourceRoute('GET', { resource: 'operation' })

    const res = await call()

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.details).toEqual({ resource: 'operation' })
    expect(reached).not.toHaveBeenCalled()
    expect(getMultiUserStateMock).not.toHaveBeenCalled()
  })

  it('answers a non-member exactly like a company outside the allowlist, without naming the company', async () => {
    key({ allowedCompanyIds: null, readOnlyCompanyIds: null })
    mockServiceClient.mockReturnValue(makeSupabaseStub(null))
    const { call, reached } = resourceRoute('POST')

    const res = await call()

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    expect(JSON.stringify(body)).not.toContain('c0ffee02-0000-4000-8000-000000000002')
    expect(reached).not.toHaveBeenCalled()
  })

  it('lets an allowlisted company and an unrestricted key through', async () => {
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee02-0000-4000-8000-000000000002', role: 'owner' }))

    key({ allowedCompanyIds: ['c0ffee01-0000-4000-8000-000000000001', 'C0FFEE02-0000-4000-8000-000000000002'], readOnlyCompanyIds: null })
    const allowlisted = resourceRoute('POST')
    expect((await allowlisted.call()).status).toBe(200)
    expect(allowlisted.reached).toHaveBeenCalledTimes(1)

    key({ allowedCompanyIds: null, readOnlyCompanyIds: null })
    const unrestricted = resourceRoute('POST')
    expect((await unrestricted.call()).status).toBe(200)
    expect(unrestricted.reached).toHaveBeenCalledTimes(1)
  })

  it('refuses a write in a read-only company with CONNECTION_READ_ONLY but serves a read', async () => {
    key({ allowedCompanyIds: ['c0ffee02-0000-4000-8000-000000000002'], readOnlyCompanyIds: ['c0ffee02-0000-4000-8000-000000000002'] })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee02-0000-4000-8000-000000000002', role: 'owner' }))

    const write = resourceRoute('POST')
    const writeRes = await write.call()
    expect(writeRes.status).toBe(403)
    expect((await writeRes.json()).error.details.code).toBe('CONNECTION_READ_ONLY')
    expect(write.reached).not.toHaveBeenCalled()

    const read = resourceRoute('GET', { resource: 'operation' })
    expect((await read.call()).status).toBe(200)
    expect(read.reached).toHaveBeenCalledTimes(1)
  })

  it('refuses a viewer write with ROLE_READ_ONLY', async () => {
    key({ allowedCompanyIds: null, readOnlyCompanyIds: null })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee02-0000-4000-8000-000000000002', role: 'viewer' }))
    const { call, reached } = resourceRoute('POST')

    const res = await call()

    expect(res.status).toBe(403)
    expect((await res.json()).error.details.code).toBe('ROLE_READ_ONLY')
    expect(reached).not.toHaveBeenCalled()
  })

  it('applies the multi-user seat gate to a non-owner', async () => {
    key({ allowedCompanyIds: null, readOnlyCompanyIds: null })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee02-0000-4000-8000-000000000002', role: 'admin' }))
    getMultiUserStateMock.mockResolvedValue({ state: 'frozen', graceEndsAt: null })
    const { call, reached } = resourceRoute('GET', { resource: 'operation' })

    const res = await call()

    expect(res.status).toBe(403)
    expect((await res.json()).error.details.capability).toBe('multi_user')
    expect(reached).not.toHaveBeenCalled()
  })

  it('fails closed on a public endpoint context', async () => {
    const seen: { denied: Response | null } = { denied: null }
    const handler = withApiV1('health.check', async (_req, ctx) => {
      seen.denied = await ctx.checkCompanyAccess('c0ffee02-0000-4000-8000-000000000002')
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })

    await handler(makeRequest('https://x.test/api/v1/health'), emptyParams())

    expect(seen.denied?.status).toBe(404)
  })
})

describe('withApiV1: ctx.companyWritable (the URL company gate verdict)', () => {
  // A read route (the payslip PDF) persists a side effect only when the
  // caller could also write the URL company. These pin what the extracted
  // gate hands the handler, so a refactor of the gate cannot flip it.
  function key(extra: Record<string, unknown>) {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: 'c0ffee01-0000-4000-8000-000000000001',
      scopes: ['payroll:read', 'payroll:write', 'operations:read'],
      mode: 'live',
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      ...extra,
    })
  }

  async function writableOnUrlCompany(): Promise<boolean | undefined> {
    const seen: { writable?: boolean } = {}
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'salary-runs.payslip.pdf',
      async (_req, ctx) => {
        seen.writable = ctx.companyWritable
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'payroll:read' },
    )
    const res = await handler(
      makeRequest('https://x.test/api/v1/companies/c0ffee01-0000-4000-8000-000000000001/salary-runs/r/payslips/e/pdf', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams('c0ffee01-0000-4000-8000-000000000001'),
    )
    expect(res.status).toBe(200)
    return seen.writable
  }

  it('is true for an owner on an unrestricted key', async () => {
    key({})
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))
    expect(await writableOnUrlCompany()).toBe(true)
  })

  it('is true for a non-owner member the seat gate lets through', async () => {
    key({ allowedCompanyIds: ['c0ffee01-0000-4000-8000-000000000001'] })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'admin' }))
    expect(await writableOnUrlCompany()).toBe(true)
  })

  it('is false for a viewer membership', async () => {
    key({})
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'viewer' }))
    expect(await writableOnUrlCompany()).toBe(false)
  })

  it('is false when the key has read-only access to the URL company (case-insensitive)', async () => {
    key({ allowedCompanyIds: ['c0ffee01-0000-4000-8000-000000000001'], readOnlyCompanyIds: ['C0FFEE01-0000-4000-8000-000000000001'] })
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee01-0000-4000-8000-000000000001', role: 'owner' }))
    expect(await writableOnUrlCompany()).toBe(false)
  })

  it('is false on a company-less route, even after ctx.checkCompanyAccess passes', async () => {
    key({})
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: 'c0ffee02-0000-4000-8000-000000000002', role: 'owner' }))
    const seen: { before?: boolean; denied?: Response | null; after?: boolean } = {}
    const handler = withApiV1<{ params: Promise<{ id: string }> }>(
      'operations.get',
      async (_req, ctx) => {
        seen.before = ctx.companyWritable
        seen.denied = await ctx.checkCompanyAccess('c0ffee02-0000-4000-8000-000000000002')
        seen.after = ctx.companyWritable
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'operations:read' },
    )

    const res = await handler(
      makeRequest('https://x.test/api/v1/operations/op-1', {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      { params: Promise.resolve({ id: 'op-1' }) },
    )

    expect(res.status).toBe(200)
    expect(seen.denied).toBeNull()
    expect(seen.before).toBe(false)
    expect(seen.after).toBe(false)
  })

  it('is false on a public endpoint context, with or without a valid key', async () => {
    key({})
    const seen: boolean[] = []
    const handler = withApiV1('health.check', async (_req, ctx) => {
      seen.push(ctx.companyWritable)
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })

    await handler(makeRequest('https://x.test/api/v1/health'), emptyParams())
    await handler(
      makeRequest('https://x.test/api/v1/health', { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      emptyParams(),
    )

    expect(seen).toEqual([false, false])
  })
})

describe('withApiV1: ctx.companyRole (the role the URL company gate read)', () => {
  // v1 mark-sent refuses the invoicing role paid_at_issue on this role
  // (lib/auth/invoicer-role.ts roleMayIssueInvoicePaid): the handler gets
  // the role the gate admitted, and none on a route without a URL company.
  const COMPANY = 'c0ffee01-0000-4000-8000-000000000001'

  function key() {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY,
      scopes: ['invoices:read', 'operations:read'],
      mode: 'live',
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
    })
  }

  it.each(['owner', 'admin', 'member', 'viewer', 'invoicer'])('is the membership role on the URL company: %s', async (role) => {
    key()
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: COMPANY, role }))
    const seen: { role?: string | null } = {}
    const handler = withApiV1<{ params: Promise<{ companyId: string }> }>(
      'invoices.list',
      async (_req, ctx) => {
        seen.role = ctx.companyRole
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'invoices:read' },
    )

    const res = await handler(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY}/invoices`, {
        headers: { Authorization: 'Bearer gnubok_sk_x' },
      }),
      companyParams(COMPANY),
    )

    expect(res.status).toBe(200)
    expect(seen.role).toBe(role)
  })

  it('is null on a company-less route, even after ctx.checkCompanyAccess passes, and on a public endpoint', async () => {
    key()
    mockServiceClient.mockReturnValue(makeSupabaseStub({ company_id: COMPANY, role: 'owner' }))
    const seen: (string | null)[] = []
    const operationHandler = withApiV1<{ params: Promise<{ id: string }> }>(
      'operations.get',
      async (_req, ctx) => {
        expect(await ctx.checkCompanyAccess(COMPANY)).toBeNull()
        seen.push(ctx.companyRole)
        return ok({ ok: true }, { requestId: ctx.requestId })
      },
      { requireScope: 'operations:read' },
    )
    const publicHandler = withApiV1('health.check', async (_req, ctx) => {
      seen.push(ctx.companyRole)
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })

    await operationHandler(
      makeRequest('https://x.test/api/v1/operations/op-1', { headers: { Authorization: 'Bearer gnubok_sk_x' } }),
      { params: Promise.resolve({ id: 'op-1' }) },
    )
    await publicHandler(makeRequest('https://x.test/api/v1/health'), emptyParams())

    expect(seen).toEqual([null, null])
  })
})

describe('companyWriteRefusal: the read-only rule the gate and GET /api-key share', () => {
  const COMPANY = '8fd5b1f4-0000-4000-8000-00000000000a'

  it('lets writes through for a non-viewer role in a company the key may write', () => {
    expect(companyWriteRefusal('owner', COMPANY, null)).toBeNull()
    expect(companyWriteRefusal('member', COMPANY, ['8fd5b1f4-0000-4000-8000-00000000000b'])).toBeNull()
  })

  it('refuses a viewer with ROLE_READ_ONLY, ahead of a read-only connection', () => {
    expect(companyWriteRefusal('viewer', COMPANY, null)).toBe('ROLE_READ_ONLY')
    expect(companyWriteRefusal('viewer', COMPANY, [COMPANY])).toBe('ROLE_READ_ONLY')
  })

  it('refuses a read-only connection with CONNECTION_READ_ONLY, compared case-insensitively', () => {
    expect(companyWriteRefusal('admin', COMPANY, [COMPANY.toUpperCase()])).toBe('CONNECTION_READ_ONLY')
  })
})

describe('withApiV1: request trace', () => {
  const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'
  const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`

  it('runs the handler in the trace of a valid traceparent header and names it in X-Trace-Id', async () => {
    let seen: string | undefined
    const handler = withApiV1('health.check', async (_req, ctx) => {
      await Promise.resolve()
      seen = getTraceId()
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })

    const res = await handler(makeRequest('https://x.test/api/v1/health', { headers: { traceparent: TRACEPARENT } }), emptyParams())
    expect(res.status).toBe(200)
    expect(seen).toBe(TRACE_ID)
    expect(res.headers.get('X-Trace-Id')).toBe(TRACE_ID)
    // The request id stays its own value.
    expect(res.headers.get('X-Request-Id')).toMatch(/^req_/)
    expect(getTraceId()).toBeUndefined()
  })

  it('mints a trace when the header is missing or invalid, and names it on a refusal too', async () => {
    let seen: string | undefined
    const handler = withApiV1('health.check', async (_req, ctx) => {
      seen = getTraceId()
      return ok({ status: 'ok' }, { requestId: ctx.requestId })
    })
    const res = await handler(
      makeRequest('https://x.test/api/v1/health', { headers: { traceparent: TRACEPARENT.toUpperCase() } }),
      emptyParams(),
    )
    expect(seen).toMatch(/^[0-9a-f]{32}$/)
    expect(seen).not.toBe(TRACE_ID)
    expect(res.headers.get('X-Trace-Id')).toBe(seen)

    const refused = await withApiV1('companies.list', async (_req, ctx) => ok({ ok: true }, { requestId: ctx.requestId }))(
      makeRequest('https://x.test/api/v1/companies'),
      emptyParams(),
    )
    expect(refused.status).toBe(401)
    expect(refused.headers.get('X-Trace-Id')).toMatch(/^[0-9a-f]{32}$/)
  })
})
