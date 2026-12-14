/**
 * The group map's session routes: GET /api/commitments/group-map and
 * POST /api/commitments/group-map/refresh. The merge and the refresh rules
 * live in lib/commitments and are tested there; here the doors.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest } from '@/tests/helpers'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))
const service = vi.hoisted(() => ({ loadGroupMap: vi.fn(), refreshGroupMap: vi.fn() }))
vi.mock('@/lib/commitments/group-map', () => service)

import { requireAuth } from '@/lib/auth/require-auth'
import { requireWritePermission } from '@/lib/auth/require-write'
import { GET } from '../group-map/route'
import { POST as refresh } from '../group-map/refresh/route'

const supabase = {}
const noParams = { params: Promise.resolve({}) } as never
type ErrorBody = { error: { code: string } }
const map = { nodes: [], edges: [], public_fetched_at: null, trees_due: 1 }

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null } as never)
  vi.mocked(requireWritePermission).mockResolvedValue({ ok: true } as never)
})

describe('GET /api/commitments/group-map', () => {
  it('answers 401 without a session', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) } as never)
    expect((await GET(createMockRequest('/api/commitments/group-map'), noParams)).status).toBe(401)
    expect(service.loadGroupMap).not.toHaveBeenCalled()
  })

  it('answers 404 COMMITMENTS_UNAVAILABLE outside the rollout', async () => {
    service.loadGroupMap.mockResolvedValue({ ok: false, code: 'COMMITMENTS_UNAVAILABLE' })
    const res = await GET(createMockRequest('/api/commitments/group-map'), noParams)
    expect(res.status).toBe(404)
    expect(((await res.json()) as ErrorBody).error.code).toBe('COMMITMENTS_UNAVAILABLE')
  })

  it('answers the map for the active company and the reader', async () => {
    service.loadGroupMap.mockResolvedValue({ ok: true, data: map })
    const res = await GET(createMockRequest('/api/commitments/group-map'), noParams)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: map })
    expect(service.loadGroupMap).toHaveBeenCalledWith({ supabase, companyId: 'company-1', userId: 'user-1' })
  })
})

describe('POST /api/commitments/group-map/refresh', () => {
  const post = () => createMockRequest('/api/commitments/group-map/refresh', { method: 'POST' })

  it('answers 401 without a session', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ user: null, supabase, error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) } as never)
    expect((await refresh(post(), noParams)).status).toBe(401)
  })

  it('is refused to a member who may not write, and spends nothing', async () => {
    vi.mocked(requireWritePermission).mockResolvedValue({ ok: false, response: NextResponse.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }) } as never)
    expect((await refresh(post(), noParams)).status).toBe(403)
    expect(service.refreshGroupMap).not.toHaveBeenCalled()
  })

  it('answers the map with what the refresh did', async () => {
    const data = { ...map, trees_due: 0, refresh: { fetched: 1, skipped: 0, stopped: null } }
    service.refreshGroupMap.mockResolvedValue({ ok: true, data })
    const res = await refresh(post(), noParams)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data })
    expect(service.refreshGroupMap).toHaveBeenCalledWith({ supabase, companyId: 'company-1', userId: 'user-1' })
  })
})
