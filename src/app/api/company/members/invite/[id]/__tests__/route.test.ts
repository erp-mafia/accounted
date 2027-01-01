/**
 * Tests for POST (re-send), PATCH (role change) and DELETE (revoke)
 * /api/company/members/invite/[id].
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createQueuedMockSupabase,
  createMockRequest,
  createMockRouteParams,
  parseJsonResponse,
} from '@/tests/helpers'

const { supabase: serviceSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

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

const getMultiUserStateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/multi-user', () => ({
  getMultiUserState: (...args: unknown[]) => getMultiUserStateMock(...args),
}))

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => serviceSupabase,
}))

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

// The limit of a byrå admin: mocked so the queued table mock's order stays
// untouched; covered in lib/company/__tests__/member-company-access.test.ts.
const exceedsLimitMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/company/member-company-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/member-company-access')>()),
  companyInvitationExceedsLimit: (...args: unknown[]) => exceedsLimitMock(...args),
}))

vi.mock('@/lib/auth/invite-tokens', () => ({
  generateInviteToken: () => ({ token: 'gnubok_inv_fresh', hash: 'hash-fresh' }),
  getInviteExpiry: () => new Date('2026-10-09T10:00:00Z'),
}))

// The mail itself goes through the real shared helper
// (lib/email/send-company-invite.ts); only its leaf dependencies are mocked,
// the same set the POST /api/company/members/invite tests use.
const sendEmailMock = vi.fn()
const isConfiguredMock = vi.fn()
vi.mock('@/lib/email/company-email-service', () => ({
  getCompanyEmailService: () => ({ isConfigured: isConfiguredMock, sendEmail: sendEmailMock }),
}))

const brandSenderMock = vi.hoisted(() => ({
  getSenderForCompany: vi.fn(),
  getBaseUrlForBrand: vi.fn(),
}))
vi.mock('@/lib/email/brand-sender', () => brandSenderMock)

const resolveBrandResultByHostMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/branding/resolve', () => ({
  resolveBrandResultByHost: (...args: unknown[]) => resolveBrandResultByHostMock(...args),
}))

const generateInviteEmailHtmlMock = vi.hoisted(() =>
  vi.fn((data: { inviteUrl: string }) => `<p>${data.inviteUrl}</p>`),
)
vi.mock('@/lib/email/invite-templates', () => ({
  generateInviteEmailSubject: () => 'subject',
  generateInviteEmailHtml: generateInviteEmailHtmlMock,
  generateInviteEmailText: () => 'text',
}))

import { POST, PATCH, DELETE } from '../route'

const routeParams = createMockRouteParams({ id: 'inv-1' })

function post(url = '/api/company/members/invite/inv-1') {
  return POST(createMockRequest(url, { method: 'POST' }), routeParams)
}

function del() {
  return DELETE(createMockRequest('/api/company/members/invite/inv-1', { method: 'DELETE' }), routeParams)
}

// An invitation whose link ran out a week ago: still 'pending' in the
// database, because nothing flips the status when the expiry passes.
const expiredPendingInvite = {
  id: 'inv-1',
  company_id: 'company-1',
  email: 'client@example.com',
  role: 'viewer',
  status: 'pending',
  expires_at: '2026-09-22T10:00:00Z',
}

const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  process.env.NEXT_PUBLIC_APP_URL = 'https://app.accounted.test'
  resolveBrandResultByHostMock.mockResolvedValue({ brand: null, lookupFailed: false })
  requireAuthMock.mockResolvedValue({
    user: { id: 'user-1', email: 'owner@example.com' },
    supabase: {},
    error: null,
  })
  requireWriteMock.mockResolvedValue({ ok: true })
  exceedsLimitMock.mockResolvedValue(false)
  getMultiUserStateMock.mockResolvedValue({ state: 'entitled', graceEndsAt: null })
  isConfiguredMock.mockReturnValue(true)
  sendEmailMock.mockResolvedValue({ success: true, messageId: 'msg-1' })
  brandSenderMock.getSenderForCompany.mockResolvedValue({
    fromName: null,
    fromAddress: null,
    replyTo: null,
    brand: null,
  })
  brandSenderMock.getBaseUrlForBrand.mockReturnValue('http://localhost:3000')
})

afterEach(() => {
  if (originalAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL
  else process.env.NEXT_PUBLIC_APP_URL = originalAppUrl
})

describe('POST /api/company/members/invite/[id] (re-send)', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await post()
    expect(res.status).toBe(401)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns 403 for a caller who is not owner or admin, before looking up the invite', async () => {
    enqueue({ data: { role: 'member' } }) // caller membership

    const { status, body } = await parseJsonResponse<{ error: string }>(await post())

    expect(status).toBe(403)
    expect(body.error).toBe('Behörighet saknas.')
    expect(findCalls('company_invitations', 'select')).toHaveLength(0)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the invitation is not in the active company', async () => {
    enqueue({ data: { role: 'owner' } }) // caller membership
    enqueue({ data: null }) // invitation lookup scoped to company-1: miss

    const { status } = await parseJsonResponse(await post())

    expect(status).toBe(404)
    // The lookup is scoped to the active company, not just the id.
    expect(findCalls('company_invitations', 'eq')).toEqual(
      expect.arrayContaining([
        ['id', 'inv-1'],
        ['company_id', 'company-1'],
      ]),
    )
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns 409 when the invitation is no longer pending', async () => {
    enqueue({ data: { role: 'admin' } })
    enqueue({ data: { ...expiredPendingInvite, status: 'accepted' } })

    const { status } = await parseJsonResponse(await post())

    expect(status).toBe(409)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses with the seat-gate envelope when multi_user is frozen', async () => {
    getMultiUserStateMock.mockResolvedValue({ state: 'frozen', graceEndsAt: null })
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: expiredPendingInvite })

    const { status, body } = await parseJsonResponse<{
      capability_blocked: boolean
      capability: string
    }>(await post())

    expect(status).toBe(403)
    expect(body.capability_blocked).toBe(true)
    expect(body.capability).toBe('multi_user')
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it("refuses to take a byrå's limited admin to one more company, and leaves the link they hold", async () => {
    exceedsLimitMock.mockResolvedValue(true)
    enqueue({ data: { role: 'admin' } })
    enqueue({ data: expiredPendingInvite })

    const { status, body } = await parseJsonResponse<{ error: string }>(await post())

    expect(status).toBe(403)
    expect(body.error).toContain('Endast en ägare av byrån')
    expect(exceedsLimitMock).toHaveBeenCalledWith(serviceSupabase, {
      companyId: 'company-1',
      senderId: 'user-1',
      invitee: { email: 'client@example.com' },
    })
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('revives an expired invitation: rotates the token, extends the expiry, re-sends the mail', async () => {
    enqueue({ data: { role: 'owner' } }) // caller membership
    enqueue({ data: expiredPendingInvite }) // invitation lookup
    enqueue({ data: { name: 'Acme AB' } }) // company name
    enqueue({ error: null }) // invitation update

    const { status, body } = await parseJsonResponse<{
      data: {
        id: string
        email: string
        role: string
        status: string
        expires_at: string
        email_sent: boolean
        inviteUrl: string
      }
    }>(await post())

    expect(status).toBe(200)
    expect(body.data).toEqual({
      id: 'inv-1',
      email: 'client@example.com',
      role: 'viewer',
      status: 'pending',
      expires_at: '2026-10-09T10:00:00.000Z',
      email_sent: true,
      inviteUrl: 'https://app.accounted.test/invite/gnubok_inv_fresh',
    })

    // A fresh hash replaces the old one (the previously mailed link dies),
    // the expiry moves forward, and the raw token never touches the DB.
    const updates = findCalls('company_invitations', 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0]![0]).toEqual({
      token_hash: 'hash-fresh',
      invited_by: 'user-1',
      expires_at: '2026-10-09T10:00:00.000Z',
      // The link is the inviter's again: the invited person's own request is
      // over, and their 30 days count from this one.
      invitee_asked_for_link_at: null,
      inviter_link_expired_at: null,
    })

    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'client@example.com' }),
    )
    expect(generateInviteEmailHtmlMock).toHaveBeenCalledWith(
      expect.objectContaining({
        companyName: 'Acme AB',
        // The hair space keeps a mail client from making a link of the address.
        inviterEmail: 'owner@example.\u200Acom',
        inviteUrl: 'https://app.accounted.test/invite/gnubok_inv_fresh',
      }),
    )
  })

  it('keeps the renewed invitation and returns the link when the mail send fails', async () => {
    sendEmailMock.mockResolvedValue({ success: false, error: 'smtp down' })
    enqueue({ data: { role: 'admin' } })
    enqueue({ data: expiredPendingInvite })
    enqueue({ data: { name: 'Acme AB' } })
    enqueue({ error: null })

    const { status, body } = await parseJsonResponse<{
      data: { email_sent: boolean; inviteUrl: string }
    }>(await post())

    expect(status).toBe(200)
    expect(body.data.email_sent).toBe(false)
    expect(body.data.inviteUrl).toBe('https://app.accounted.test/invite/gnubok_inv_fresh')
  })

  it('returns 500 and sends nothing when the token update fails', async () => {
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: expiredPendingInvite })
    enqueue({ data: { name: 'Acme AB' } })
    enqueue({ error: { message: 'boom' } })

    const { status } = await parseJsonResponse(await post())

    expect(status).toBe(500)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('503s before rotating the token when the brand lookup fails', async () => {
    resolveBrandResultByHostMock.mockResolvedValue({ brand: null, lookupFailed: true })
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: expiredPendingInvite })
    enqueue({ data: { name: 'Acme AB' } })

    const { status } = await parseJsonResponse(
      await post('https://portal.brand.test/api/company/members/invite/inv-1'),
    )

    expect(status).toBe(503)
    // The link the invitee already holds is left alone.
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

describe('DELETE /api/company/members/invite/[id] (revoke)', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await del()
    expect(res.status).toBe(401)
  })

  it('returns 403 for a caller who is not owner or admin', async () => {
    enqueue({ data: { role: 'viewer' } })
    const { status, body } = await parseJsonResponse<{ error: string }>(await del())
    expect(status).toBe(403)
    expect(body.error).toBe('Behörighet saknas.')
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('returns 404 when the invitation is not in the active company', async () => {
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: null })
    const { status } = await parseJsonResponse(await del())
    expect(status).toBe(404)
  })

  it('returns 400 when the invitation is no longer pending', async () => {
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: { ...expiredPendingInvite, status: 'revoked' } })
    const { status } = await parseJsonResponse(await del())
    expect(status).toBe(400)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('revokes a pending invitation', async () => {
    enqueue({ data: { role: 'admin' } })
    enqueue({ data: expiredPendingInvite })
    enqueue({ error: null })

    const { status, body } = await parseJsonResponse<{ data: { revoked: string } }>(await del())

    expect(status).toBe(200)
    expect(body.data).toEqual({ revoked: 'inv-1' })
    const updates = findCalls('company_invitations', 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0]![0]).toEqual({ status: 'revoked' })
  })
})

describe('PATCH /api/company/members/invite/[id] (role change)', () => {
  const INVITE_ID = '3a9e5c21-7b4d-4f80-8c2e-5d6f7a8b9c01'
  const pendingInvite = {
    id: INVITE_ID,
    company_id: 'company-1',
    email: 'client@example.com',
    role: 'viewer',
    status: 'pending',
  }

  function patch(body: unknown, id = INVITE_ID) {
    return PATCH(
      createMockRequest(`/api/company/members/invite/${id}`, { method: 'PATCH', body }),
      createMockRouteParams({ id }),
    )
  }

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: {},
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await patch({ role: 'member' })
    expect(res.status).toBe(401)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('returns 400 for a role an invitation cannot grant, owner included', async () => {
    for (const body of [{ role: 'owner' }, { role: 'boss' }, {}]) {
      const res = await patch(body)
      expect(res.status).toBe(400)
    }
    expect(findCalls('company_members', 'select')).toHaveLength(0)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('returns 403 for a caller who is not owner or admin, before looking up the invite', async () => {
    enqueue({ data: { role: 'member' } }) // caller membership

    const { status, body } = await parseJsonResponse<{ error: string }>(await patch({ role: 'admin' }))

    expect(status).toBe(403)
    expect(body.error).toBe('Behörighet saknas.')
    expect(findCalls('company_invitations', 'select')).toHaveLength(0)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('returns 404 when the invitation is not in the active company', async () => {
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: null })

    const { status } = await parseJsonResponse(await patch({ role: 'member' }))

    expect(status).toBe(404)
    expect(findCalls('company_invitations', 'eq')).toEqual(
      expect.arrayContaining([
        ['id', INVITE_ID],
        ['company_id', 'company-1'],
      ]),
    )
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('answers 404 for a path id that is not a uuid, before any read', async () => {
    const { status } = await parseJsonResponse(await patch({ role: 'member' }, 'inv-1'))
    expect(status).toBe(404)
    expect(findCalls('company_members', 'select')).toHaveLength(0)
  })

  it('returns 409 when the invitation is no longer pending', async () => {
    enqueue({ data: { role: 'admin' } })
    enqueue({ data: { ...pendingInvite, status: 'accepted' } })

    const { status } = await parseJsonResponse(await patch({ role: 'member' }))

    expect(status).toBe(409)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('returns 409 when the invitation stopped being pending before the write', async () => {
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: pendingInvite })
    enqueue({ data: [] }) // conditional update matched no row

    const { status } = await parseJsonResponse(await patch({ role: 'member' }))

    expect(status).toBe(409)
  })

  it('changes the role of a pending invitation, conditional on it still being pending', async () => {
    enqueue({ data: { role: 'admin' } })
    enqueue({ data: pendingInvite })
    enqueue({ data: [{ id: INVITE_ID }] })

    const { status, body } = await parseJsonResponse<{ data: { id: string; role: string; status: string } }>(
      await patch({ role: 'admin' }),
    )

    expect(status).toBe(200)
    expect(body.data).toEqual({ id: INVITE_ID, email: 'client@example.com', role: 'admin', status: 'pending' })
    expect(findCalls('company_invitations', 'update')).toEqual([[{ role: 'admin' }]])
    expect(findCalls('company_invitations', 'eq').slice(-3)).toEqual([
      ['id', INVITE_ID],
      ['company_id', 'company-1'],
      ['status', 'pending'],
    ])
    // A role change rotates no token and mails nothing.
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(getMultiUserStateMock).not.toHaveBeenCalled()
  })

  it("refuses to give a byrå's limited admin more than an owner has chosen", async () => {
    exceedsLimitMock.mockResolvedValue(true)
    enqueue({ data: { role: 'admin' } })
    enqueue({ data: pendingInvite })

    const { status, body } = await parseJsonResponse<{ error: string }>(await patch({ role: 'admin' }))

    expect(status).toBe(403)
    expect(body.error).toContain('Endast en ägare av byrån')
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })

  it('writes nothing when the role is unchanged', async () => {
    enqueue({ data: { role: 'owner' } })
    enqueue({ data: pendingInvite })

    const { status } = await parseJsonResponse(await patch({ role: 'viewer' }))

    expect(status).toBe(200)
    expect(findCalls('company_invitations', 'update')).toHaveLength(0)
  })
})
