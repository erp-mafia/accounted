import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

/**
 * The invited person asks for a new link with the expired one as the only
 * thing they hold (sendNewLinkToInvitee), through the real shared re-issue
 * (reissue-invitation.ts). The mail helpers, the limiter, the seat state and
 * the origin lookup are mocked; nothing is ever sent.
 */
const mocks = vi.hoisted(() => ({
  sendCompanyInviteMail: vi.fn(),
  sendTeamInviteMail: vi.fn(),
  checkRateLimit: vi.fn(),
  getMultiUserState: vi.fn(),
  resolveRequestAppOrigin: vi.fn(),
}))
vi.mock('@/lib/email/send-company-invite', () => ({ sendCompanyInviteMail: mocks.sendCompanyInviteMail }))
vi.mock('@/lib/email/send-team-invite', () => ({ sendTeamInviteMail: mocks.sendTeamInviteMail }))
vi.mock('@/lib/auth/rate-limit-http', () => ({ checkRateLimit: mocks.checkRateLimit }))
vi.mock('@/lib/entitlements/multi-user', () => ({ getMultiUserState: mocks.getMultiUserState }))
vi.mock('@/lib/domains/trusted-app-origin', () => ({ resolveRequestAppOrigin: mocks.resolveRequestAppOrigin }))

import { sendNewLinkToInvitee } from '@/lib/company/invitee-new-link'
import { hashInviteToken } from '@/lib/auth/invite-tokens'

const { supabase, setTable, findCalls, calls, reset } = createTableMockSupabase()

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const OLD_TOKEN = `gnubok_inv_${'o'.repeat(43)}`
const OLD_HASH = hashInviteToken(OLD_TOKEN)
const EXPIRED_AT = new Date(Date.now() - 2 * DAY).toISOString()

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as unknown as Logger
const request = new Request('http://localhost/api/team/accept/new-link', { method: 'POST' })
const ask = () => sendNewLinkToInvitee(supabase as never, request, OLD_TOKEN, log)

const companyInvite = (overrides: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  company_id: 'company-1',
  email: 'invited@example.com',
  status: 'pending',
  expires_at: EXPIRED_AT,
  invited_by: 'inviter-1',
  invitee_asked_for_link_at: null,
  inviter_link_expired_at: null,
  companies: { name: 'Exempelbolaget AB' },
  ...overrides,
})
const teamInvite = (overrides: Record<string, unknown> = {}) => ({
  id: 'tinv-1',
  team_id: 'team-1',
  email: 'invited@example.com',
  status: 'pending',
  expires_at: EXPIRED_AT,
  invited_by: 'inviter-1',
  invitee_asked_for_link_at: null,
  inviter_link_expired_at: null,
  teams: { kind: 'byra' },
  ...overrides,
})

/** No write and no mail: the invitation is exactly as it was. */
function expectNothingHappened() {
  expect(calls.filter((c) => ['update', 'insert', 'upsert', 'delete'].includes(c.method))).toEqual([])
  expect(mocks.sendCompanyInviteMail).not.toHaveBeenCalled()
  expect(mocks.sendTeamInviteMail).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mocks.sendCompanyInviteMail.mockResolvedValue({ inviteUrl: 'https://app.example.test/invite/x', emailSent: true })
  mocks.sendTeamInviteMail.mockResolvedValue({ inviteUrl: 'https://app.example.test/invite/x', emailSent: true })
  mocks.checkRateLimit.mockResolvedValue({ ok: true })
  mocks.getMultiUserState.mockResolvedValue({ state: 'entitled', graceEndsAt: null })
  mocks.resolveRequestAppOrigin.mockResolvedValue('https://app.example.test')
  setTable('profiles', { data: { email: 'inviter@example.com' } })
})

describe('a company invitation', () => {
  beforeEach(() => {
    setTable('company_invitations', [{ data: companyInvite() }, { data: [{ id: 'inv-1' }] }])
    setTable('company_members', { data: { role: 'admin', companies: { archived_at: null, name: 'Exempelbolaget AB' } } })
  })

  it('gets a new 24 hour link, mailed to the address on the invitation', async () => {
    expect(await ask()).toBe('sent')

    const [[written]] = findCalls('company_invitations', 'update') as [[Record<string, string>]]
    expect(Object.keys(written).sort()).toEqual(['expires_at', 'invitee_asked_for_link_at', 'inviter_link_expired_at', 'token_hash'])
    // The first renewal: the link that ran out was the inviter's own.
    expect(written.inviter_link_expired_at).toBe(EXPIRED_AT)
    expect(Math.abs(new Date(written.expires_at!).getTime() - Date.now() - DAY)).toBeLessThan(5_000)
    expect(Math.abs(new Date(written.invitee_asked_for_link_at!).getTime() - Date.now())).toBeLessThan(5_000)

    // The mailed token is the one stored, and not the old one.
    expect(mocks.sendCompanyInviteMail).toHaveBeenCalledTimes(1)
    const mail = mocks.sendCompanyInviteMail.mock.calls[0]![0]
    expect(hashInviteToken(mail.token)).toBe(written.token_hash)
    expect(mail.token).not.toBe(OLD_TOKEN)
    expect(mail).toMatchObject({
      companyId: 'company-1',
      companyName: 'Exempelbolaget AB',
      email: 'invited@example.com',
      inviterEmail: 'inviter@example.com',
      appOrigin: 'https://app.example.test',
    })
  })

  it('replaces only the link it was asked with, and only while the invitation is pending', async () => {
    await ask()
    const update = calls.findIndex((c) => c.table === 'company_invitations' && c.method === 'update')
    expect(calls.slice(update + 1, update + 5).map((c) => [c.method, ...c.args])).toEqual([
      ['eq', 'id', 'inv-1'],
      ['eq', 'token_hash', OLD_HASH],
      ['eq', 'status', 'pending'],
      ['select', 'id'],
    ])
  })

  it('mails nothing when another request or the inviter got there first', async () => {
    setTable('company_invitations', [{ data: companyInvite() }, { data: [] }])
    expect(await ask()).toBe('changed_meanwhile')
    expect(mocks.sendCompanyInviteMail).not.toHaveBeenCalled()
  })

  it.each([
    ['accepted', { status: 'accepted' }],
    ['revoked', { status: 'revoked' }],
    ['marked expired', { status: 'expired' }],
    ['still valid', { expires_at: new Date(Date.now() + HOUR).toISOString() }],
    ['expired more than 30 days ago', { expires_at: new Date(Date.now() - 31 * DAY).toISOString() }],
  ])('does nothing for an invitation that is %s', async (_name, overrides) => {
    setTable('company_invitations', { data: companyInvite(overrides) })
    expect(await ask()).toBe('not_renewable')
    expectNothingHappened()
    // Refused on the row alone: no limit is spent and no one is looked up.
    expect(mocks.checkRateLimit).not.toHaveBeenCalled()
    expect(findCalls('company_members', 'select')).toHaveLength(0)
  })

  it.each([
    ['has left the company, or the company is archived', null],
    ['is a member without the right to invite', { role: 'member', companies: {} }],
    ['is a viewer', { role: 'viewer', companies: {} }],
  ])('does nothing when the inviter %s', async (_name, membership) => {
    setTable('company_members', { data: membership })
    expect(await ask()).toBe('inviter_may_not_invite')
    expectNothingHappened()
    // The live membership of the inviter, in this company only.
    expect(findCalls('company_members', 'eq')).toEqual([
      ['user_id', 'inviter-1'],
      ['company_id', 'company-1'],
    ])
    expect(findCalls('company_members', 'is')).toEqual([['companies.archived_at', null]])
  })

  it('does nothing when the company has no seat for another person', async () => {
    mocks.getMultiUserState.mockResolvedValue({ state: 'frozen', graceEndsAt: null })
    expect(await ask()).toBe('seats_frozen')
    expectNothingHappened()
  })

  it('is limited per invitation to one mail in 10 minutes and three a day', async () => {
    await ask()
    expect(mocks.checkRateLimit.mock.calls.map(([options]) => options)).toEqual([
      { prefix: 'invitation:new-link:10m', identifier: 'inv-1', maxRequests: 1, windowMs: 10 * 60 * 1000 },
      { prefix: 'invitation:new-link:day', identifier: 'inv-1', maxRequests: 3, windowMs: DAY },
    ])
  })

  it.each([0, 1])('does nothing once a limit is reached (window %i)', async (window) => {
    for (let i = 0; i < window; i++) mocks.checkRateLimit.mockResolvedValueOnce({ ok: true })
    mocks.checkRateLimit.mockResolvedValueOnce({ ok: false })
    expect(await ask()).toBe('too_often')
    expectNothingHappened()
  })

  it('leaves the held link alone when the brand of the host cannot be read', async () => {
    mocks.resolveRequestAppOrigin.mockRejectedValue(new Error('brand lookup failed'))
    expect(await ask()).toBe('failed')
    expectNothingHappened()
  })

  it.each([
    ['was refused', () => mocks.sendCompanyInviteMail.mockResolvedValue({ inviteUrl: 'x', emailSent: false })],
    ['threw', () => mocks.sendCompanyInviteMail.mockRejectedValue(new Error('smtp down'))],
  ])('takes the new link back when the mail %s, so the old one can be asked with again', async (_name, fail) => {
    const askedBefore = new Date(Date.now() - 5 * DAY).toISOString()
    const inviterLinkExpiredAt = new Date(Date.now() - 6 * DAY).toISOString()
    setTable('company_invitations', [
      { data: companyInvite({ invitee_asked_for_link_at: askedBefore, inviter_link_expired_at: inviterLinkExpiredAt }) },
      { data: [{ id: 'inv-1' }] },
      { data: null },
    ])
    fail()
    expect(await ask()).toBe('not_sent')

    const [[issued], [takenBack]] = findCalls('company_invitations', 'update') as [[{ token_hash: string }], [unknown]]
    expect(takenBack).toEqual({
      token_hash: OLD_HASH,
      expires_at: EXPIRED_AT,
      invitee_asked_for_link_at: askedBefore,
      inviter_link_expired_at: inviterLinkExpiredAt,
    })
    // Only the link nobody received: one the inviter sent meanwhile stays.
    expect(findCalls('company_invitations', 'eq').slice(-3)).toEqual([
      ['id', 'inv-1'],
      ['token_hash', issued.token_hash],
      ['status', 'pending'],
    ])
  })

  it('sends nothing on a failed read', async () => {
    setTable('company_invitations', { error: { message: 'timeout' } })
    expect(await ask()).toBe('failed')
    setTable('company_invitations', { data: companyInvite() })
    setTable('company_members', { error: { message: 'timeout' } })
    expect(await ask()).toBe('failed')
    expectNothingHappened()
  })

  it('logs the kind and id of the invitation, never the address, the token or the link', async () => {
    await ask()
    expect(log.info).toHaveBeenCalledWith('invited person asked for a new link', { outcome: 'sent', kind: 'company', invitationId: 'inv-1' })

    // Refused, failed on the way, and not mailed: each names the invitation too.
    setTable('company_invitations', { data: companyInvite({ status: 'revoked' }) })
    await ask()
    expect(log.info).toHaveBeenLastCalledWith('invited person asked for a new link', { outcome: 'not_renewable', kind: 'company', invitationId: 'inv-1' })
    setTable('company_invitations', { data: companyInvite() })
    mocks.resolveRequestAppOrigin.mockRejectedValueOnce(new Error('brand lookup failed'))
    await ask()
    expect(log.error).toHaveBeenLastCalledWith(
      'invited person asked for a new link: nothing sent',
      expect.any(Error),
      { outcome: 'failed', kind: 'company', invitationId: 'inv-1' },
    )
    mocks.sendCompanyInviteMail.mockResolvedValue({ inviteUrl: 'x', emailSent: false })
    setTable('company_invitations', [{ data: companyInvite() }, { data: [{ id: 'inv-1' }] }, { error: { message: 'down' } }])
    await ask()

    const written = JSON.stringify([vi.mocked(log.info).mock.calls, vi.mocked(log.error).mock.calls])
    expect(written).not.toMatch(/invited@example\.com|gnubok_inv_|\/invite\//)
    expect(written).not.toContain(OLD_HASH)
  })
})

describe('a byrå-team invitation', () => {
  beforeEach(() => {
    setTable('company_invitations', { data: null })
    setTable('team_invitations', [{ data: teamInvite() }, { data: [{ id: 'tinv-1' }] }])
    setTable('team_members', { data: { role: 'owner' } })
  })

  it('gets a new link through the same re-issue, in the team mail', async () => {
    expect(await ask()).toBe('sent')
    const [[written]] = findCalls('team_invitations', 'update') as [[Record<string, string>]]
    expect(Object.keys(written).sort()).toEqual(['expires_at', 'invitee_asked_for_link_at', 'inviter_link_expired_at', 'token_hash'])
    // The first renewal: the link that ran out was the inviter's own.
    expect(written.inviter_link_expired_at).toBe(EXPIRED_AT)
    const mail = mocks.sendTeamInviteMail.mock.calls[0]![0]
    expect(mail).toMatchObject({ teamId: 'team-1', email: 'invited@example.com', inviterEmail: 'inviter@example.com' })
    expect(hashInviteToken(mail.token)).toBe(written.token_hash)
    expect(mocks.sendCompanyInviteMail).not.toHaveBeenCalled()
  })

  it.each([
    ['a personal team', { teams: { kind: 'personal' } }, 'unknown_link'],
    ['one expired more than 30 days ago', { expires_at: new Date(Date.now() - 31 * DAY).toISOString() }, 'not_renewable'],
    ['a revoked one', { status: 'revoked' }, 'not_renewable'],
  ])('does nothing for %s', async (_name, overrides, outcome) => {
    setTable('team_invitations', { data: teamInvite(overrides) })
    expect(await ask()).toBe(outcome)
    expectNothingHappened()
  })

  it.each([null, { role: 'member' }])('does nothing when the inviter may not invite (%o)', async (membership) => {
    setTable('team_members', { data: membership })
    expect(await ask()).toBe('inviter_may_not_invite')
    expectNothingHappened()
  })

  it('does nothing for a link no invitation has', async () => {
    setTable('team_invitations', { data: null })
    expect(await ask()).toBe('unknown_link')
    expectNothingHappened()
    expect(log.info).toHaveBeenCalledWith('invited person asked for a new link', { outcome: 'unknown_link' })
  })
})
