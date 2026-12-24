import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createHash } from 'node:crypto'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

const rpc = vi.fn()
const updateUserById = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => ({ rpc, auth: { admin: { updateUserById } } }),
}))

import { GET, POST } from '../route'

const TOKEN = 'merge-token-abc'
const HASH = createHash('sha256').update(TOKEN).digest('hex')

function signIn(user: { id: string; email?: string } | null, status = 401) {
  if (user) {
    requireAuthMock.mockResolvedValue({ user, supabase: {}, error: null })
  } else {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status }),
    })
  }
}

function preview(headers: Record<string, string> = { 'X-Merge-Token': TOKEN }) {
  return GET(createMockRequest('/api/account/merge/confirm', { method: 'GET', headers }))
}

function confirm(body: unknown = { token: TOKEN }) {
  return POST(createMockRequest('/api/account/merge/confirm', { method: 'POST', body }))
}

beforeEach(() => {
  vi.clearAllMocks()
  updateUserById.mockResolvedValue({ data: {}, error: null })
})

describe('GET /api/account/merge/confirm', () => {
  it('returns 401 when unauthenticated', async () => {
    signIn(null)
    const { status } = await parseJsonResponse(await preview())
    expect(status).toBe(401)
  })

  it('answers 404 without a token header', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await preview({}))
    expect(status).toBe(404)
    expect(body.error.code).toBe('ACCOUNT_MERGE_LINK_NOT_FOUND')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('shows what the merge moves, for the login that asked, and is never cached', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({
      data: {
        state: 'ready',
        from_email: 'other@testbrand.example',
        companies: [{ id: 'c1', name: 'Klient AB', role: 'admin' }],
        teams: [],
        agent_keys: 0,
      },
      error: null,
    })
    const res = await preview()
    const { status, body } = await parseJsonResponse<{ data: Record<string, unknown> }>(res)
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ state: 'ready', from_email: 'other@testbrand.example', into_email: 'me@testbrand.example' })
    expect(rpc).toHaveBeenCalledWith('account_merge_preview', { p_token_hash: HASH, p_into: 'user-1' })
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  })

  it('says a link this login already merged is done', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: { state: 'merged' }, error: null })
    const { status, body } = await parseJsonResponse<{ data: unknown }>(await preview())
    expect(status).toBe(200)
    expect(body.data).toEqual({ state: 'merged' })
  })

  it.each([
    ['wrong_account', 403, 'ACCOUNT_MERGE_WRONG_ACCOUNT'],
    ['expired', 410, 'ACCOUNT_MERGE_LINK_EXPIRED'],
    ['used', 410, 'ACCOUNT_MERGE_LINK_USED'],
    ['not_found', 404, 'ACCOUNT_MERGE_LINK_NOT_FOUND'],
    ['other_has_bankid', 409, 'ACCOUNT_MERGE_OTHER_HAS_BANKID'],
  ])('answers the state %s as its refusal', async (state, status, code) => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: { state }, error: null })
    const res = await parseJsonResponse<{ error: { code: string } }>(await preview())
    expect(res.status).toBe(status)
    expect(res.body.error.code).toBe(code)
  })
})

describe('POST /api/account/merge/confirm', () => {
  it('returns 401 when unauthenticated', async () => {
    signIn(null)
    const { status } = await parseJsonResponse(await confirm())
    expect(status).toBe(401)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('answers the second step when the session has not passed it', async () => {
    signIn(null, 403)
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await confirm())
    expect(status).toBe(403)
    expect(body.error.code).toBe('AUTH_SECOND_STEP_REQUIRED')
  })

  it('returns 400 without a token', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    const { status } = await parseJsonResponse(await confirm({}))
    expect(status).toBe(400)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('merges, bans the merged login and answers its address', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({
      data: { companies: 2, agent_keys_revoked: 1, from_user_id: 'user-2', from_email: 'other@testbrand.example' },
      error: null,
    })
    const { status, body } = await parseJsonResponse<{ data: { from_email: string; moved: Record<string, number> } }>(
      await confirm(),
    )
    expect(status).toBe(200)
    expect(rpc).toHaveBeenCalledWith('merge_user_accounts', { p_token_hash: HASH, p_into: 'user-1' })
    expect(updateUserById).toHaveBeenCalledWith('user-2', { ban_duration: '876000h' })
    expect(body.data).toEqual({ from_email: 'other@testbrand.example', moved: { companies: 2, agent_keys_revoked: 1 } })
  })

  it('still answers the merge when the ban fails: the login has no way in left', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: { from_user_id: 'user-2', from_email: 'other@testbrand.example' }, error: null })
    updateUserById.mockResolvedValue({ data: null, error: { message: 'gotrue down' } })
    const { status } = await parseJsonResponse(await confirm())
    expect(status).toBe(200)
  })

  it.each([
    [{ code: '42501', details: 'wrong_account' }, 403, 'ACCOUNT_MERGE_WRONG_ACCOUNT'],
    [{ code: 'P0002', details: 'not_found' }, 404, 'ACCOUNT_MERGE_LINK_NOT_FOUND'],
    [{ code: '22023', details: 'expired' }, 410, 'ACCOUNT_MERGE_LINK_EXPIRED'],
    [{ code: '22023', details: 'merged' }, 409, 'ACCOUNT_MERGE_ALREADY_DONE'],
    [{ code: '22023', details: 'other_has_second_factor' }, 409, 'ACCOUNT_MERGE_OTHER_HAS_SECOND_FACTOR'],
  ])('maps the refusal %o', async (error, status, code) => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: null, error: { message: 'refused', ...error } })
    const res = await parseJsonResponse<{ error: { code: string } }>(await confirm())
    expect(res.status).toBe(status)
    expect(res.body.error.code).toBe(code)
    expect(updateUserById).not.toHaveBeenCalled()
  })

  it('answers a failure, not a refusal, for an error without a refusal word', async () => {
    signIn({ id: 'user-1', email: 'me@testbrand.example' })
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied for function', details: null } })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await confirm())
    expect(status).toBe(500)
    expect(body.error.code).toBe('ACCOUNT_MERGE_FAILED')
  })
})
