/**
 * POST /api/company/members/[id]/owner: the owner hands the owner role to an
 * admin. The rules live in transfer_company_ownership (proven against real
 * Postgres in tests/pg/transfer-company-ownership.pg.test.ts); here the route
 * passes the session's user and the active company, and maps the answer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
  routeRpcCalls,
} from '@/tests/helpers'

const { supabase: serviceSupabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const requireWriteMock = vi.fn()
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => requireWriteMock(...args),
}))

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => serviceSupabase,
}))

import { POST } from '../route'

const MEMBER_ID = '6f1c2b8e-0d4a-4c3e-9a51-2b7d8e9f0a11'

function post(id: string = MEMBER_ID) {
  return POST(
    createMockRequest(`/api/company/members/${id}/owner`, { method: 'POST' }),
    createMockRouteParams({ id }),
  )
}

const transferCalls = () =>
  routeRpcCalls(serviceSupabase.rpc).filter((call) => call[0] === 'transfer_company_ownership')

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1', email: 'owner@example.com' },
    supabase: {},
    error: null,
  })
  requireWriteMock.mockResolvedValue({ ok: true })
})

describe('POST /api/company/members/[id]/owner', () => {
  it('returns 401 when not authenticated, and hands nothing over', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await post()
    expect(res.status).toBe(401)
    expect(transferCalls()).toHaveLength(0)
  })

  it('answers 404 for a path id that is not a uuid, before calling the database', async () => {
    const { status } = await parseJsonResponse(await post('new'))
    expect(status).toBe(404)
    expect(transferCalls()).toHaveLength(0)
  })

  it("hands over with the session's user and the active company, never ids from the request", async () => {
    enqueue({ data: 'user-2' })

    const { status, body } = await parseJsonResponse<{ data: { member_id: string; owner_user_id: string } }>(
      await post(),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ member_id: MEMBER_ID, owner_user_id: 'user-2' })
    expect(transferCalls()).toEqual([
      [
        'transfer_company_ownership',
        { p_company_id: 'company-1', p_from_user_id: 'user-1', p_to_member_id: MEMBER_ID },
      ],
    ])
  })

  it('returns 403 when the caller is not the owner', async () => {
    enqueue({ error: { code: '42501', message: 'only the owner hands over the company' } })

    const { status, body } = await parseJsonResponse<{ error: string }>(await post())

    expect(status).toBe(403)
    expect(body.error).toBe('Bara ägaren kan lämna över företaget.')
  })

  it('returns 404 when the member is not in the company', async () => {
    enqueue({ error: { code: 'P0002', message: 'no such member in the company' } })

    const { status, body } = await parseJsonResponse<{ error: string }>(await post())

    expect(status).toBe(404)
    expect(body.error).toBe('Medlem hittades inte.')
  })

  it.each([
    ['self', 'Du är redan ägare av företaget.'],
    ['not_admin', 'Bara en administratör kan bli ägare. Gör personen till administratör först.'],
    ['team', 'Denna medlem läggs till via teamet och kan inte bli ägare.'],
  ])('returns 400 when the database refuses the member (%s)', async (detail, message) => {
    enqueue({ error: { code: '22023', message: 'refused', details: detail } })

    const { status, body } = await parseJsonResponse<{ error: string }>(await post())

    expect(status).toBe(400)
    expect(body.error).toBe(message)
  })

  it('returns 500 for any other database error', async () => {
    enqueue({ error: { code: '40001', message: 'could not serialize access' } })

    const { status, body } = await parseJsonResponse<{ error: string }>(await post())

    expect(status).toBe(500)
    expect(body.error).toBe('Kunde inte lämna över ägarskapet.')
  })
})
