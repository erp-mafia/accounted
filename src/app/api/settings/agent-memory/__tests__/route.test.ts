import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const COMPANY = '11111111-1111-4111-8111-111111111111'

const user = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => requireAuthMock(...a) }))

const getActiveCompanyIdMock = vi.fn()
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: (...a: unknown[]) => getActiveCompanyIdMock(...a),
  requireCompanyId: vi.fn(),
}))

const isAdminMock = vi.fn()
vi.mock('@/lib/auth/require-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/require-write')>()
  return {
    requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
    isCompanyAdmin: (...a: unknown[]) => isAdminMock(...a),
    // The settings writer asks the role again (lib/operations/access.ts).
    getCompanyRole: vi.fn().mockResolvedValue({ ok: true, role: 'owner' }),
    companyAdminRequiredResponse: actual.companyAdminRequiredResponse,
  }
})

import { GET, PATCH } from '../route'

const routeParams = { params: Promise.resolve({}) }
const patch = (body: unknown) => PATCH(createMockRequest('/api/settings/agent-memory', { method: 'PATCH', body }), routeParams)

beforeEach(() => {
  vi.clearAllMocks()
  user.reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase: user.supabase, error: null })
  getActiveCompanyIdMock.mockResolvedValue(COMPANY)
  isAdminMock.mockResolvedValue(true)
})

describe('GET /api/settings/agent-memory', () => {
  it('401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: null, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await GET(createMockRequest('/api/settings/agent-memory'), routeParams)).status).toBe(401)
  })

  it("answers the company's choice", async () => {
    user.enqueue({ data: { agent_memory_requires_approval: true } })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await GET(createMockRequest('/api/settings/agent-memory'), routeParams))
    expect(status).toBe(200)
    expect(body.data).toEqual({ requires_approval: true })
  })

  it('answers false before the column exists', async () => {
    user.enqueue({ error: { code: '42703', message: 'column company_settings.agent_memory_requires_approval does not exist' } })
    const { body } = await parseJsonResponse<{ data: unknown }>(await GET(createMockRequest('/api/settings/agent-memory'), routeParams))
    expect(body.data).toEqual({ requires_approval: false })
  })
})

describe('PATCH /api/settings/agent-memory', () => {
  it('401 when unauthenticated', async () => {
    requireAuthMock.mockResolvedValue({ user: null, supabase: null, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) })
    expect((await patch({ requires_approval: true })).status).toBe(401)
  })

  it('403 for a member who is not an owner or admin, before anything is written', async () => {
    isAdminMock.mockResolvedValue(false)
    expect((await patch({ requires_approval: false })).status).toBe(403)
    expect(user.supabase.from).not.toHaveBeenCalledWith('company_settings')
  })

  it('400 on anything but the one boolean', async () => {
    expect((await patch({})).status).toBe(400)
    expect((await patch({ requires_approval: 'yes' })).status).toBe(400)
    expect((await patch({ requires_approval: true, other: 1 })).status).toBe(400)
  })

  it('404 when the company has no settings row', async () => {
    user.enqueue({ data: null })
    expect((await patch({ requires_approval: true })).status).toBe(404)
  })

  it("saves the choice through the settings writer and answers it", async () => {
    user.enqueue({ data: { company_id: COMPANY, agent_memory_requires_approval: true } })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await patch({ requires_approval: true }))
    expect(status).toBe(200)
    expect(body.data).toEqual({ requires_approval: true })
    expect(user.supabase.from).toHaveBeenCalledWith('company_settings')
  })
})
