/**
 * GET /api/company/members: the roster, the pending invitations and, for the
 * byrå of a client company, the profile choice its invite form requires.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'

const { supabase: serviceSupabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => serviceSupabase,
}))

const getMultiUserStateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/multi-user', () => ({
  getMultiUserState: (...args: unknown[]) => getMultiUserStateMock(...args),
}))

const readClientProfileChoiceMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/company/client-profile', () => ({
  readClientProfileChoice: (...args: unknown[]) => readClientProfileChoiceMock(...args),
}))

const byraConnectionsReachingMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/byra/access', () => ({
  byraConnectionsReaching: (...args: unknown[]) => byraConnectionsReachingMock(...args),
  byraAccessHref: (companyId: string) => `/byra/access?client=${companyId}`,
}))

import { GET } from '../route'

const routeParams = { params: Promise.resolve({}) }
const get = () => GET(createMockRequest('/api/company/members', { method: 'GET' }), routeParams)

function enqueueRoster(role: string) {
  enqueue({ data: [{ id: 'm-1', user_id: 'user-1', role, source: 'team', joined_at: '2026-10-01T00:00:00Z' }] })
  enqueue({ data: [{ id: 'user-1', email: 'byra@example.com' }] }) // profiles
  enqueue({ data: [] }) // pending invitations
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1', email: 'byra@example.com' }, supabase: {}, error: null })
  getMultiUserStateMock.mockResolvedValue({ state: 'entitled', graceEndsAt: null })
  readClientProfileChoiceMock.mockResolvedValue(null)
  byraConnectionsReachingMock.mockResolvedValue(null)
})

describe('GET /api/company/members', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await get()).status).toBe(401)
  })

  it('returns the profile choice to the byrå of a client company', async () => {
    readClientProfileChoiceMock.mockResolvedValue({ current: null, preselected: 'limited-company-no-employees' })
    enqueueRoster('admin')
    const { status, body } = await parseJsonResponse<{ data: { canInvite: boolean; profileChoice: unknown } }>(await get())
    expect(status).toBe(200)
    expect(body.data.canInvite).toBe(true)
    expect(body.data.profileChoice).toEqual({ current: null, preselected: 'limited-company-no-employees' })
    expect(readClientProfileChoiceMock).toHaveBeenCalledWith(serviceSupabase, 'company-1', 'user-1')
  })

  it('returns no profile choice to a company that is not a byrå client', async () => {
    enqueueRoster('owner')
    const { status, body } = await parseJsonResponse<{ data: { profileChoice: unknown } }>(await get())
    expect(status).toBe(200)
    expect(body.data.profileChoice).toBeNull()
  })

  it('never asks for the choice when the caller cannot invite', async () => {
    enqueueRoster('member')
    const { body } = await parseJsonResponse<{ data: { canInvite: boolean; profileChoice: unknown } }>(await get())
    expect(body.data.canInvite).toBe(false)
    expect(body.data.profileChoice).toBeNull()
    expect(readClientProfileChoiceMock).not.toHaveBeenCalled()
  })

  it("returns each member's name for the attribution lines, null without one", async () => {
    enqueue({
      data: [
        { id: 'm-1', user_id: 'user-1', role: 'owner', source: 'direct', joined_at: '2026-10-01T00:00:00Z' },
        { id: 'm-2', user_id: 'user-2', role: 'member', source: 'direct', joined_at: '2026-10-02T00:00:00Z' },
      ],
    })
    enqueue({
      data: [
        { id: 'user-1', email: 'jonas@example.com', full_name: ' Jonas Ek ' },
        { id: 'user-2', email: 'anna@example.com', full_name: null },
      ],
    })
    enqueue({ data: [] })
    const { body } = await parseJsonResponse<{ data: { members: { user_id: string; email: string; full_name: string | null }[] } }>(await get())
    expect(body.data.members.map((m) => [m.user_id, m.email, m.full_name])).toEqual([
      ['user-1', 'jonas@example.com', 'Jonas Ek'],
      ['user-2', 'anna@example.com', null],
    ])
  })

  describe('who of the byrå reaches the company', () => {
    type Reach = { byraName: string; count: number; accessHref: string | null } | null
    const reachOf = async () => (await parseJsonResponse<{ data: { byraReach: Reach } }>(await get())).body.data.byraReach

    it("counts the byrå's connections for anyone who may open Användare, with the link for the byrå's managers", async () => {
      byraConnectionsReachingMock.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån AB', connections: 3, viewerManagesByra: true })
      enqueueRoster('member')
      expect(await reachOf()).toEqual({ byraName: 'Byrån AB', count: 3, accessHref: '/byra/access?client=company-1' })
      expect(byraConnectionsReachingMock).toHaveBeenCalledWith(serviceSupabase, 'company-1', 'user-1')
    })

    it("shows no link to Åtkomst to someone who does not manage the byrå", async () => {
      byraConnectionsReachingMock.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån AB', connections: 2, viewerManagesByra: false })
      enqueueRoster('owner')
      expect(await reachOf()).toEqual({ byraName: 'Byrån AB', count: 2, accessHref: null })
    })

    it('says nothing without a connection, or for a company that is not a byrå client', async () => {
      byraConnectionsReachingMock.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån AB', connections: 0, viewerManagesByra: true })
      enqueueRoster('owner')
      expect(await reachOf()).toBeNull()
      byraConnectionsReachingMock.mockResolvedValue(null)
      enqueueRoster('owner')
      expect(await reachOf()).toBeNull()
    })

    it('still serves the roster when the count cannot be read', async () => {
      byraConnectionsReachingMock.mockRejectedValue(new Error('api_keys read failed'))
      enqueueRoster('owner')
      const { status, body } = await parseJsonResponse<{ data: { members: unknown[]; byraReach: Reach } }>(await get())
      expect(status).toBe(200)
      expect(body.data.members).toHaveLength(1)
      expect(body.data.byraReach).toBeNull()
    })

    it('reads nothing of the byrå for a caller who is not signed in', async () => {
      requireAuthMock.mockResolvedValue({
        user: null,
        supabase: {},
        error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
      })
      expect((await get()).status).toBe(401)
      expect(byraConnectionsReachingMock).not.toHaveBeenCalled()
    })
  })
})
