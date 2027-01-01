import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  createMockRouteParams,
  createQueuedMockSupabase,
  parseJsonResponse,
} from '@/tests/helpers'

// PATCH/DELETE /api/team/members/[id] (WL-08 gap fix, the last frozen team
// surface): byrå-only role changes and removals with last-owner protection.
// Company-side effects are the DB triggers' job (AFTER UPDATE re-sync,
// BEFORE DELETE source='team' cleanup) and are pg-tested, not mocked here.

const { supabase: serviceSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => serviceSupabase,
}))

import { PATCH, DELETE } from '../route'

const mockUser = { id: 'user-1', email: 'chef@byra.se' }
const routeParams = createMockRouteParams({ id: 'tm-target' })

const patchReq = (role: string) =>
  createMockRequest('/api/team/members/tm-target', { method: 'PATCH', body: { role } })
const deleteReq = () =>
  createMockRequest('/api/team/members/tm-target', { method: 'DELETE' })

/** The caller's own row on the target's team: they reach every client unless said otherwise. */
const caller = (role: string, allCompanies = true) => ({ role, all_companies: allCompanies })

const targetRow = (
  overrides: Partial<{ role: string; kind: string; user_id: string; all_companies: boolean }> = {},
) => ({
  id: 'tm-target',
  team_id: 'team-b',
  user_id: overrides.user_id ?? 'user-2',
  role: overrides.role ?? 'member',
  all_companies: overrides.all_companies ?? true,
  teams: { kind: overrides.kind ?? 'byra' },
})

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  requireAuthMock.mockResolvedValue({ user: mockUser, supabase: serviceSupabase, error: null })
})

describe('PATCH /api/team/members/[id]', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: serviceSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await PATCH(patchReq('admin'), routeParams)
    expect(res.status).toBe(401)
  })

  it('returns 400 for an invalid role', async () => {
    const res = await PATCH(patchReq('viewer'), routeParams)
    expect(res.status).toBe(400)
  })

  it('returns 404 when the membership row does not exist', async () => {
    enqueue({ data: null })
    const { status } = await parseJsonResponse(await PATCH(patchReq('admin'), routeParams))
    expect(status).toBe(404)
  })

  it('returns 403 with the legacy message for a personal-team membership', async () => {
    enqueue({ data: targetRow({ kind: 'personal' }) })
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await PATCH(patchReq('admin'), routeParams),
    )
    expect(status).toBe(403)
    expect(body.error).toBe('Team har bara en ägare och kan inte ändras.')
  })

  it('returns 403 when the caller is a plain team member', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('member') })
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await PATCH(patchReq('admin'), routeParams),
    )
    expect(status).toBe(403)
    expect(body.error).toBe('Behörighet saknas.')
  })

  it('only an owner may grant the owner role', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('admin') })
    const { status } = await parseJsonResponse(await PATCH(patchReq('owner'), routeParams))
    expect(status).toBe(403)
    expect(findCalls('team_members', 'update')).toHaveLength(0)
  })

  it("only an owner may change an owner's role", async () => {
    enqueue({ data: targetRow({ role: 'owner' }) })
    enqueue({ data: caller('admin') })
    const { status } = await parseJsonResponse(await PATCH(patchReq('member'), routeParams))
    expect(status).toBe(403)
    expect(findCalls('team_members', 'update')).toHaveLength(0)
  })

  it('returns 409 when demoting the last owner', async () => {
    enqueue({ data: targetRow({ role: 'owner' }) })
    enqueue({ data: caller('owner') })
    // owner count
    enqueue({ data: null, count: 1 })
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await PATCH(patchReq('admin'), routeParams),
    )
    expect(status).toBe(409)
    expect(body.error).toBe('Teamet måste ha minst en ägare.')
    expect(findCalls('team_members', 'update')).toHaveLength(0)
  })

  it('demotes a non-last owner when the caller is an owner', async () => {
    enqueue({ data: targetRow({ role: 'owner' }) })
    enqueue({ data: caller('owner') })
    enqueue({ data: null, count: 2 })
    // update
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{
      data: { id: string; role: string }
    }>(await PATCH(patchReq('admin'), routeParams))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ id: 'tm-target', role: 'admin' })
    const updates = findCalls('team_members', 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0]![0]).toEqual({ role: 'admin' })
  })

  it('promotes a member to admin for a byrå admin caller', async () => {
    enqueue({ data: targetRow({ role: 'member' }) })
    enqueue({ data: caller('admin') })
    // update
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{
      data: { id: string; user_id: string; team_id: string; role: string }
    }>(await PATCH(patchReq('admin'), routeParams))
    expect(status).toBe(200)
    expect(body.data).toEqual({
      id: 'tm-target',
      user_id: 'user-2',
      team_id: 'team-b',
      role: 'admin',
    })
    const updates = findCalls('team_members', 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0]![0]).toEqual({ role: 'admin' })
  })

  it('returns 403 for an admin limited to chosen companies, whoever the target is', async () => {
    for (const role of ['member', 'admin', 'owner']) {
      enqueue({ data: targetRow({ role }) })
      enqueue({ data: caller('admin', false) })
      expect((await PATCH(patchReq('member'), routeParams)).status).toBe(403)
    }
    // Their own row is no exception.
    enqueue({ data: targetRow({ role: 'admin', user_id: 'user-1', all_companies: false }) })
    enqueue({ data: caller('admin', false) })
    expect((await PATCH(patchReq('owner'), routeParams)).status).toBe(403)
    expect(findCalls('team_members', 'update')).toHaveLength(0)
  })

  it('only an owner may change the role of an admin limited to chosen companies', async () => {
    enqueue({ data: targetRow({ role: 'admin', all_companies: false }) })
    enqueue({ data: caller('admin') })
    expect((await PATCH(patchReq('member'), routeParams)).status).toBe(403)
    expect(findCalls('team_members', 'update')).toHaveLength(0)

    enqueue({ data: targetRow({ role: 'admin', all_companies: false }) })
    enqueue({ data: caller('owner') })
    enqueue({ data: null }) // update
    expect((await PATCH(patchReq('member'), routeParams)).status).toBe(200)
    expect(findCalls('team_members', 'update')).toEqual([[{ role: 'member' }]])
  })

  it('is a no-op (no write) when the role is unchanged', async () => {
    enqueue({ data: targetRow({ role: 'admin' }) })
    enqueue({ data: caller('owner') })
    const { status, body } = await parseJsonResponse<{ data: { role: string } }>(
      await PATCH(patchReq('admin'), routeParams),
    )
    expect(status).toBe(200)
    expect(body.data.role).toBe('admin')
    expect(findCalls('team_members', 'update')).toHaveLength(0)
  })
})

describe('PATCH /api/team/members/[id] with companyIds', () => {
  const companyA = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const companyB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const companiesReq = (companyIds: unknown) =>
    createMockRequest('/api/team/members/tm-target', { method: 'PATCH', body: { companyIds } })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: serviceSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await PATCH(companiesReq([companyA]), routeParams)
    expect(res.status).toBe(401)
  })

  it('returns 400 for an empty choice or a non-uuid id', async () => {
    expect((await PATCH(companiesReq([]), routeParams)).status).toBe(400)
    expect((await PATCH(companiesReq(['not-a-uuid']), routeParams)).status).toBe(400)
  })

  it('returns 404 when the membership row does not exist', async () => {
    enqueue({ data: null })
    const res = await PATCH(companiesReq([companyA]), routeParams)
    expect(res.status).toBe(404)
  })

  it('returns 403 when the caller is a plain team member', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('member') })
    const res = await PATCH(companiesReq([companyA]), routeParams)
    expect(res.status).toBe(403)
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('returns 400 when the target is an owner: owners have every company', async () => {
    enqueue({ data: targetRow({ role: 'owner' }) })
    enqueue({ data: caller('owner') })
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await PATCH(companiesReq([companyA]), routeParams),
    )
    expect(status).toBe(400)
    expect(body.error).toBe('Ägare når alltid alla bolag.')
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('limits an admin to the chosen companies when an owner asks', async () => {
    enqueue({ data: targetRow({ role: 'admin' }) })
    enqueue({ data: caller('owner') })
    enqueue({ data: [{ id: companyA }] })
    enqueue({ data: { email: 'konsult@byra.se' } }) // profile
    enqueue({ data: [] }) // pending invitations: none
    enqueue({}) // set_team_member_companies
    expect((await PATCH(companiesReq([companyA]), routeParams)).status).toBe(200)
    expect(serviceSupabase.rpc).toHaveBeenCalledWith('set_team_member_companies', {
      p_team_member_id: 'tm-target',
      p_company_ids: [companyA],
    })
  })

  it('only an owner sets or lifts the limit on an admin', async () => {
    for (const choice of [[companyA], null]) {
      enqueue({ data: targetRow({ role: 'admin', all_companies: choice !== null }) })
      enqueue({ data: caller('admin') })
      const { status, body } = await parseJsonResponse<{ error: string }>(
        await PATCH(companiesReq(choice), routeParams),
      )
      expect(status).toBe(403)
      expect(body.error).toBe('Endast en ägare kan ändra vilka bolag en administratör når.')
    }
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('returns 403 when a limited admin gives a member every company', async () => {
    enqueue({ data: targetRow({ all_companies: false }) })
    enqueue({ data: caller('admin', false) })
    expect((await PATCH(companiesReq(null), routeParams)).status).toBe(403)
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('returns 400 when a chosen company is not a client of the team', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('admin') })
    enqueue({ data: [{ id: companyA }] }) // companyB is not on the team
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await PATCH(companiesReq([companyA, companyB]), routeParams),
    )
    expect(status).toBe(400)
    expect(body.error).toBe('Ett eller flera bolag hör inte till byrån.')
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })

  it('limits a member to the chosen companies', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('admin') })
    enqueue({ data: [{ id: companyA }, { id: companyB }] })
    enqueue({ data: { email: 'konsult@byra.se' } }) // profile
    enqueue({ data: [] }) // pending invitations to the team's companies: none
    enqueue({}) // set_team_member_companies

    const { status, body } = await parseJsonResponse<{
      data: { all_companies: boolean; company_ids: string[] }
    }>(await PATCH(companiesReq([companyA, companyB]), routeParams))

    expect(status).toBe(200)
    expect(body.data).toMatchObject({ all_companies: false, company_ids: [companyA, companyB] })
    expect(serviceSupabase.rpc).toHaveBeenCalledWith('set_team_member_companies', {
      p_team_member_id: 'tm-target',
      p_company_ids: [companyA, companyB],
    })
    expect(findCalls('companies', 'eq')).toContainEqual(['team_id', 'team-b'])
  })

  it('null gives the member every company again, for an admin target too', async () => {
    enqueue({ data: targetRow({ role: 'admin' }) })
    enqueue({ data: caller('owner') })
    enqueue({}) // set_team_member_companies

    const { status, body } = await parseJsonResponse<{ data: { all_companies: boolean } }>(
      await PATCH(companiesReq(null), routeParams),
    )
    expect(status).toBe(200)
    expect(body.data.all_companies).toBe(true)
    expect(serviceSupabase.rpc).toHaveBeenCalledWith('set_team_member_companies', {
      p_team_member_id: 'tm-target',
      p_company_ids: null,
    })
  })

  it('returns 500 when the write fails', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('admin') })
    enqueue({ data: [{ id: companyA }] })
    enqueue({ data: { email: 'konsult@byra.se' } }) // profile
    enqueue({ data: [] }) // pending invitations: none
    enqueue({ error: { message: 'boom' } }) // set_team_member_companies
    const res = await PATCH(companiesReq([companyA]), routeParams)
    expect(res.status).toBe(500)
    expect(serviceSupabase.rpc).toHaveBeenCalledTimes(1)
  })

  it('revokes first the pending invitations to the companies the member loses, and no others', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('admin') })
    enqueue({ data: [{ id: companyA }] }) // the one company they keep
    enqueue({ data: { email: 'Konsult@byra.se' } }) // profile
    enqueue({
      data: [
        { id: 'inv-kept', company_id: companyA },
        { id: 'inv-lost', company_id: companyB },
        { id: 'inv-unrelated', company_id: 'company-c' },
      ],
    })
    enqueue({ data: [{ company_id: companyB }] }) // reached through the team: not company-c
    enqueue({ data: [{ id: 'inv-lost' }] }) // revoke
    enqueue({}) // set_team_member_companies

    expect((await PATCH(companiesReq([companyA]), routeParams)).status).toBe(200)

    expect(findCalls('company_members', 'in')).toEqual([['company_id', [companyB, 'company-c']]])
    expect(findCalls('company_invitations', 'update')).toEqual([[{ status: 'revoked' }]])
    expect(findCalls('company_invitations', 'in')).toEqual([['id', ['inv-lost']]])
    expect(findCalls('company_invitations', 'eq')).toContainEqual(['email', 'konsult@byra.se'])
    // They stay in the team: an invitation to it is not touched.
    expect(findCalls('team_invitations', 'update')).toHaveLength(0)
  })

  it('changes nothing (500) when an invitation cannot be revoked', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('admin') })
    enqueue({ data: [{ id: companyA }] })
    enqueue({ data: { email: 'konsult@byra.se' } })
    enqueue({ data: [{ id: 'inv-lost', company_id: companyB }] })
    enqueue({ data: [{ company_id: companyB }] })
    enqueue({ error: { message: 'down' } })

    expect((await PATCH(companiesReq([companyA]), routeParams)).status).toBe(500)
    expect(serviceSupabase.rpc).not.toHaveBeenCalled()
  })
})

describe('DELETE /api/team/members/[id]', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: serviceSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await DELETE(deleteReq(), routeParams)
    expect(res.status).toBe(401)
  })

  it('returns 404 when the membership row does not exist', async () => {
    enqueue({ data: null })
    const { status } = await parseJsonResponse(await DELETE(deleteReq(), routeParams))
    expect(status).toBe(404)
  })

  it('returns 403 with the legacy message for a personal-team membership', async () => {
    enqueue({ data: targetRow({ kind: 'personal' }) })
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await DELETE(deleteReq(), routeParams),
    )
    expect(status).toBe(403)
    expect(body.error).toBe('Team har bara en ägare och kan inte ändras.')
  })

  it('returns 403 when the caller is a plain team member', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('member') })
    const { status } = await parseJsonResponse(await DELETE(deleteReq(), routeParams))
    expect(status).toBe(403)
    expect(findCalls('team_members', 'delete')).toHaveLength(0)
  })

  it('returns 403 when the caller is an admin limited to chosen companies', async () => {
    enqueue({ data: targetRow() })
    enqueue({ data: caller('admin', false) })
    expect((await DELETE(deleteReq(), routeParams)).status).toBe(403)
    expect(findCalls('team_members', 'delete')).toHaveLength(0)
  })

  it('only an owner may remove an owner', async () => {
    enqueue({ data: targetRow({ role: 'owner' }) })
    enqueue({ data: caller('admin') })
    const { status } = await parseJsonResponse(await DELETE(deleteReq(), routeParams))
    expect(status).toBe(403)
    expect(findCalls('team_members', 'delete')).toHaveLength(0)
  })

  it('only an owner may remove an admin limited to chosen companies', async () => {
    enqueue({ data: targetRow({ role: 'admin', all_companies: false }) })
    enqueue({ data: caller('admin') })
    expect((await DELETE(deleteReq(), routeParams)).status).toBe(403)
    expect(findCalls('team_members', 'delete')).toHaveLength(0)

    enqueue({ data: targetRow({ role: 'admin', all_companies: false }) })
    enqueue({ data: caller('owner') })
    enqueue({ data: { email: 'konsult@byra.se' } }) // profile
    enqueue({ data: [] }) // team invitations
    enqueue({ data: [] }) // open company invitations
    enqueue({ data: null, error: null }) // delete
    expect((await DELETE(deleteReq(), routeParams)).status).toBe(200)
    expect(findCalls('team_members', 'delete')).toHaveLength(1)
  })

  it('returns 409 when removing the last owner', async () => {
    enqueue({ data: targetRow({ role: 'owner', user_id: 'user-1' }) })
    enqueue({ data: caller('owner') })
    enqueue({ data: null, count: 1 })
    const { status, body } = await parseJsonResponse<{ error: string }>(
      await DELETE(deleteReq(), routeParams),
    )
    expect(status).toBe(409)
    expect(body.error).toBe('Teamet måste ha minst en ägare.')
    expect(findCalls('team_members', 'delete')).toHaveLength(0)
  })

  it('removes a member for a byrå admin; company cleanup is the trigger', async () => {
    enqueue({ data: targetRow({ role: 'member' }) })
    enqueue({ data: caller('admin') })
    enqueue({ data: { email: 'konsult@byra.se' } }) // profile
    enqueue({ data: [] }) // team invitation revoke: none pending
    enqueue({ data: [] }) // pending invitations to the team's companies: none
    // delete
    enqueue({ data: null })
    const { status, body } = await parseJsonResponse<{
      data: { id: string; removed: boolean }
    }>(await DELETE(deleteReq(), routeParams))
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: 'tm-target', removed: true })
    expect(findCalls('team_members', 'delete')).toHaveLength(1)
    // The route never touches company_members: the BEFORE DELETE sync trigger
    // owns that cleanup (migration 20260331010000).
    expect(findCalls('company_members', 'delete')).toHaveLength(0)
  })

  it('revokes first the invitations that would let the member back in', async () => {
    enqueue({ data: targetRow({ role: 'member' }) })
    enqueue({ data: caller('admin') })
    enqueue({ data: { email: 'konsult@byra.se' } }) // profile
    enqueue({ data: [{ id: 'tinv-1' }] }) // team invitation revoke
    // Pending invitations to the address in the team's companies ...
    enqueue({ data: [{ id: 'inv-a', company_id: 'company-a' }, { id: 'inv-b', company_id: 'company-b' }] })
    // ... of which the member reaches one through the team.
    enqueue({ data: [{ company_id: 'company-a' }] })
    enqueue({ data: [{ id: 'inv-a' }] }) // company invitation revoke
    enqueue({ data: null }) // delete

    expect((await DELETE(deleteReq(), routeParams)).status).toBe(200)

    expect(findCalls('team_invitations', 'update')).toEqual([[{ status: 'revoked' }]])
    expect(findCalls('team_invitations', 'eq')).toEqual([
      ['team_id', 'team-b'],
      ['email', 'konsult@byra.se'],
      ['status', 'pending'],
    ])
    expect(findCalls('company_members', 'eq')).toEqual([
      ['user_id', 'user-2'],
      ['source', 'team'],
    ])
    // An invitation to a company the member was not in is left alone.
    expect(findCalls('company_invitations', 'update')).toEqual([[{ status: 'revoked' }]])
    expect(findCalls('company_invitations', 'in')).toEqual([['id', ['inv-a']]])
    expect(findCalls('team_members', 'delete')).toHaveLength(1)
  })

  it('keeps the member (500) when an invitation cannot be revoked', async () => {
    enqueue({ data: targetRow({ role: 'member' }) })
    enqueue({ data: caller('admin') })
    enqueue({ data: { email: 'konsult@byra.se' } })
    enqueue({ error: { message: 'down' } })

    expect((await DELETE(deleteReq(), routeParams)).status).toBe(500)
    expect(findCalls('team_members', 'delete')).toHaveLength(0)
  })
})
