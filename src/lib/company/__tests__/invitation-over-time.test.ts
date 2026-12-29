import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createMockRequest, createMockRouteParams, createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

/**
 * One invitation through several steps, kept in memory: what the previous step
 * wrote is what the next one reads. The writes are the real ones (the invited
 * person's request, the inviter's re-send, the two routes that remove a
 * member); mail, limiter, seats and origin are mocked, and nothing is sent.
 */
const { supabase, setTable, reset } = createTableMockSupabase()

const mocks = vi.hoisted(() => ({ sendMail: vi.fn(), requireAuth: vi.fn() }))
vi.mock('@/lib/email/send-company-invite', () => ({ sendCompanyInviteMail: mocks.sendMail }))
vi.mock('@/lib/email/send-team-invite', () => ({ sendTeamInviteMail: mocks.sendMail }))
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/entitlements/multi-user', () => ({ getMultiUserState: vi.fn(async () => ({ state: 'entitled', graceEndsAt: null })) }))
vi.mock('@/lib/domains/trusted-app-origin', () => ({ resolveRequestAppOrigin: vi.fn(async () => 'https://app.example.test') }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => mocks.requireAuth(...args) }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn(async () => 'company-1'),
  requireCompanyId: vi.fn(async () => 'company-1'),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => supabase }))

import { DELETE as removeCompanyMember } from '@/app/api/company/members/[id]/route'
import { DELETE as removeTeamMember, PATCH as changeTeamMember } from '@/app/api/team/members/[id]/route'
import { hashInviteToken } from '@/lib/auth/invite-tokens'
import { sendNewLinkToInvitee } from '@/lib/company/invitee-new-link'
import { reissueInvitation } from '@/lib/company/reissue-invitation'

const DAY = 24 * 60 * 60 * 1000
const FIRST_TOKEN = `gnubok_inv_${'a'.repeat(43)}`
const SENT = new Date('2026-11-01T09:00:00Z')
/** The inviter's own link runs out 24 hours after it was sent; `day` counts from then. */
const onDay = (day: number) => vi.setSystemTime(new Date(SENT.getTime() + DAY + day * DAY + 1000))

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger

type Row = Record<string, unknown>
let invitation: Row
/** The last token mailed: what the invited person holds. */
const held = () => (mocks.sendMail.mock.lastCall?.[0] as { token: string } | undefined)?.token ?? FIRST_TOKEN
const ask = (token = held()) =>
  sendNewLinkToInvitee(supabase as never, new Request('http://localhost/'), token, log)

/** A one-row table: filters are honoured, an update changes the row. */
function answerInvitation(chain: { method: string; args: unknown[] }[]) {
  const matches = chain.every(({ method, args: [column, value] }) => {
    if (String(column).includes('.')) return true // a filter on the joined company
    if (method === 'eq') return invitation[column as string] === value
    if (method === 'in') return (value as unknown[]).includes(invitation[column as string])
    return true
  })
  const update = chain.find((c) => c.method === 'update')
  if (update) {
    if (matches) invitation = { ...invitation, ...(update.args[0] as Row) }
    return { data: matches ? [{ id: invitation.id }] : [] }
  }
  const single = chain.some((c) => c.method === 'maybeSingle' || c.method === 'single')
  const row = matches ? { ...invitation } : null
  return { data: single ? row : row ? [row] : [] }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.clearAllMocks()
  mocks.sendMail.mockReset()
  mocks.sendMail.mockResolvedValue({ inviteUrl: 'https://app.example.test/invite/x', emailSent: true })
  reset()
  invitation = {
    id: 'inv-1',
    company_id: 'company-1',
    email: 'invited@example.com',
    status: 'pending',
    token_hash: hashInviteToken(FIRST_TOKEN),
    expires_at: new Date(SENT.getTime() + DAY).toISOString(),
    invited_by: 'inviter-1',
    invitee_asked_for_link_at: null,
    inviter_link_expired_at: null,
    companies: { name: 'Exempelbolaget AB' },
  }
  setTable('company_invitations', answerInvitation)
  setTable('company_members', { data: { role: 'owner', companies: {} } })
  setTable('profiles', { data: { email: 'invited@example.com' } })
  return () => {
    vi.useRealTimers()
  }
})

describe('the 30 days count from the last link the inviter sent', () => {
  it('a renewal on day 29 works, and day 31 is refused', async () => {
    onDay(29)
    expect(await ask()).toBe('sent')
    onDay(31)
    expect(await ask()).toBe('not_renewable')
    expect(mocks.sendMail).toHaveBeenCalledTimes(1)
  })

  it('is not moved by several renewals', async () => {
    for (const day of [1, 5, 12, 20, 28]) {
      onDay(day)
      expect(await ask()).toBe('sent')
      expect(invitation.inviter_link_expired_at).toBe(new Date(SENT.getTime() + DAY).toISOString())
    }
    onDay(31)
    expect(await ask()).toBe('not_renewable')
    expect(mocks.sendMail).toHaveBeenCalledTimes(5)
  })

  it("starts over with the inviter's own re-send, which also clears the mark", async () => {
    onDay(20)
    expect(await ask()).toBe('sent')
    expect(invitation.invitee_asked_for_link_at).not.toBeNull()

    onDay(25)
    await reissueInvitation(
      supabase as never,
      { kind: 'company', id: 'inv-1', companyId: 'company-1', companyName: 'Exempelbolaget AB', email: 'invited@example.com', appOrigin: 'https://app.example.test' },
      { who: 'inviter', userId: 'inviter-1', email: 'inviter@example.com' },
      log,
    )
    expect(invitation).toMatchObject({ invitee_asked_for_link_at: null, inviter_link_expired_at: null })

    onDay(40)
    expect(await ask()).toBe('sent')
    onDay(57)
    expect(await ask()).toBe('not_renewable')
  })

  it('each link renews once: the one before it is dead', async () => {
    onDay(2)
    expect(await ask(FIRST_TOKEN)).toBe('sent')
    onDay(4)
    expect(await ask(FIRST_TOKEN)).toBe('unknown_link')
    expect(await ask()).toBe('sent')
  })
})

describe('a removed member does not renew their way back in', () => {
  beforeEach(() => {
    onDay(3)
    mocks.requireAuth.mockResolvedValue({ user: { id: 'admin-1', email: 'admin@example.com' }, supabase: {}, error: null })
  })

  it('invited directly, joined through the team, removed from the team', async () => {
    setTable('team_members', [
      { data: { id: 'tm-1', team_id: 'team-1', user_id: 'user-2', role: 'member', teams: { kind: 'byra' } } },
      { data: { role: 'admin', all_companies: true } }, // the caller
      { data: null }, // the delete
    ])
    setTable('team_invitations', { data: [] })
    setTable('company_members', [{ data: [{ company_id: 'company-1' }] }, { data: { role: 'owner', companies: {} } }])

    const res = await removeTeamMember(createMockRequest('/api/team/members/tm-1', { method: 'DELETE' }), createMockRouteParams({ id: 'tm-1' }))
    expect(res).toBeInstanceOf(NextResponse)
    expect(res.status).toBe(200)

    expect(invitation.status).toBe('revoked')
    expect(await ask()).toBe('not_renewable')
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })

  it('invited directly, joined through the team, limited to other companies of the team', async () => {
    const other = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    setTable('team_members', [
      { data: { id: 'tm-1', team_id: 'team-1', user_id: 'user-2', role: 'member', teams: { kind: 'byra' } } },
      { data: { role: 'admin', all_companies: true } }, // the caller
    ])
    setTable('companies', { data: [{ id: other }] })
    setTable('company_members', [{ data: [{ company_id: 'company-1' }] }, { data: { role: 'owner', companies: {} } }])
    setTable('rpc:set_team_member_companies', { data: null })

    const res = await changeTeamMember(
      createMockRequest('/api/team/members/tm-1', { method: 'PATCH', body: { companyIds: [other] } }),
      createMockRouteParams({ id: 'tm-1' }),
    )
    expect(res.status).toBe(200)

    expect(invitation.status).toBe('revoked')
    expect(await ask()).toBe('not_renewable')
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })

  it('removed from the company with an invitation still pending', async () => {
    setTable('company_members', [
      { data: { role: 'admin', all_companies: true } }, // the caller
      { data: { id: 'm-1', user_id: 'user-2', role: 'member', source: 'direct' } },
      { data: [{ id: 'm-1' }] }, // the delete: the row it removed
      { data: { role: 'owner', companies: {} } }, // the inviter, still there
    ])

    const res = await removeCompanyMember(createMockRequest('/api/company/members/m-1', { method: 'DELETE' }), createMockRouteParams({ id: 'm-1' }))
    expect(res.status).toBe(200)

    expect(invitation.status).toBe('revoked')
    expect(await ask()).toBe('not_renewable')
    expect(mocks.sendMail).not.toHaveBeenCalled()
  })
})
