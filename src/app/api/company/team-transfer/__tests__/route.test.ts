/**
 * GET /api/company/team-transfer and POST /api/company/team-transfer/[id]:
 * the owner of the active company sees and answers a byrå's ask to take the
 * company in; nobody else sees it or answers it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, parseJsonResponse } from '@/tests/helpers'

const service = { tag: 'service' }
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requireWrite: vi.fn(),
  isOwner: vi.fn(),
  pending: vi.fn(),
  decide: vi.fn(),
  brands: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: (...a: unknown[]) => mocks.requireWrite(...a) }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service }))
vi.mock('@/lib/branding/team-brands', () => ({ resolveBrandsForTeams: (...a: unknown[]) => mocks.brands(...a) }))
vi.mock('@/lib/clients/take-in', () => ({
  isCompanyOwner: (...a: unknown[]) => mocks.isOwner(...a),
  readPendingTakeIn: (...a: unknown[]) => mocks.pending(...a),
  decideTakeIn: (...a: unknown[]) => mocks.decide(...a),
}))

import { GET } from '../route'
import { POST } from '../[id]/route'

const REQUEST_ID = '6f1c2b8e-0d4a-4c3e-9a51-2b7d8e9f0a11'
const routeParams = createMockRouteParams({ id: REQUEST_ID })

function get() {
  return GET(createMockRequest('/api/company/team-transfer'), createMockRouteParams({}) as never)
}

function post(body: unknown) {
  return POST(createMockRequest(`/api/company/team-transfer/${REQUEST_ID}`, { method: 'POST', body }), routeParams)
}

type ErrorBody = { error: { code: string } }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireAuth.mockResolvedValue({ user: { id: 'user-1', email: 'owner@example.com' }, supabase: {}, error: null })
  mocks.requireWrite.mockResolvedValue({ ok: true })
  mocks.isOwner.mockResolvedValue(true)
  mocks.pending.mockResolvedValue({ id: REQUEST_ID, teamId: 'team-1', byraName: 'Byrån', requestedBy: 'Rådgivaren', createdAt: '2026-11-29T10:00:00Z' })
  mocks.brands.mockResolvedValue(new Map([['team-1', { domain: 'byran.accounted.se', appName: 'Byrån' }]]))
  mocks.decide.mockResolvedValue({ ok: true })
})

describe('GET /api/company/team-transfer', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: {}, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await get()).status).toBe(401)
    expect(mocks.pending).not.toHaveBeenCalled()
  })

  it('shows nothing to a member who is not the owner', async () => {
    mocks.isOwner.mockResolvedValue(false)
    const { status, body } = await parseJsonResponse<{ data: { request: unknown } }>(await get())
    expect(status).toBe(200)
    expect(body.data.request).toBeNull()
    expect(mocks.pending).not.toHaveBeenCalled()
  })

  it('shows the owner the open ask with the byrå domain', async () => {
    const { status, body } = await parseJsonResponse<{ data: { request: Record<string, unknown> } }>(await get())
    expect(status).toBe(200)
    expect(mocks.isOwner).toHaveBeenCalledWith(service, 'company-1', 'user-1')
    expect(body.data.request).toEqual({
      id: REQUEST_ID,
      byra_name: 'Byrån',
      requested_by: 'Rådgivaren',
      created_at: '2026-11-29T10:00:00Z',
      brand_domain: 'byran.accounted.se',
    })
  })

  it('answers null when there is no open ask', async () => {
    mocks.pending.mockResolvedValue(null)
    const { body } = await parseJsonResponse<{ data: { request: unknown } }>(await get())
    expect(body.data.request).toBeNull()
  })
})

describe('POST /api/company/team-transfer/[id]', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: {}, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await post({ decision: 'accept' })).status).toBe(401)
    expect(mocks.decide).not.toHaveBeenCalled()
  })

  it('answers 400 for a decision that is neither accept nor decline', async () => {
    expect((await post({ decision: 'maybe' })).status).toBe(400)
    expect((await post({})).status).toBe(400)
    expect(mocks.decide).not.toHaveBeenCalled()
  })

  it('answers 403 to anyone but the owner', async () => {
    mocks.isOwner.mockResolvedValue(false)
    const { status, body } = await parseJsonResponse<ErrorBody>(await post({ decision: 'accept' }))
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
    expect(mocks.decide).not.toHaveBeenCalled()
  })

  it('answers 404 for an id that is not a uuid', async () => {
    const res = await POST(
      createMockRequest('/api/company/team-transfer/nope', { method: 'POST', body: { decision: 'accept' } }),
      createMockRouteParams({ id: 'nope' }),
    )
    expect(res.status).toBe(404)
    expect(mocks.decide).not.toHaveBeenCalled()
  })

  it('answers 404 for an ask on another company', async () => {
    mocks.decide.mockResolvedValue({ ok: false, reason: 'not_found' })
    expect((await post({ decision: 'accept' })).status).toBe(404)
  })

  it('answers 409 for an ask that no longer holds', async () => {
    mocks.decide.mockResolvedValue({ ok: false, reason: 'refused', message: 'the company is already a byrå client' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await post({ decision: 'accept' }))
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
  })

  it('accepts for the owner of the active company', async () => {
    const { status, body } = await parseJsonResponse<{ data: { decision: string } }>(await post({ decision: 'accept' }))
    expect(status).toBe(200)
    expect(body.data.decision).toBe('accept')
    expect(mocks.decide).toHaveBeenCalledWith(service, { requestId: REQUEST_ID, companyId: 'company-1', userId: 'user-1', decision: 'accept' })
  })

  it('declines for the owner', async () => {
    expect((await post({ decision: 'decline' })).status).toBe(200)
    expect(mocks.decide).toHaveBeenCalledWith(service, expect.objectContaining({ decision: 'decline' }))
  })
})
