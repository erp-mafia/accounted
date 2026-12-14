import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

// The mail extension's seam. Absent by default, as in a build without it.
const { mailService } = vi.hoisted(() => ({
  mailService: {} as { prepareGrantRevocation?: (userId: string) => Promise<unknown> },
}))
vi.mock('@/lib/mail-search/service', () => ({ getMailSearchService: () => mailService }))

const { prepareConsentEnds, later } = vi.hoisted(() => ({ prepareConsentEnds: vi.fn(), later: { tasks: [] as Array<() => unknown> } }))
vi.mock('@/lib/bank-feed/service', () => ({ prepareConsentEnds }))
vi.mock('next/server', async (original) => ({ ...(await original<typeof import('next/server')>()), after: (task: () => unknown) => { later.tasks.push(task) } }))

import { createClient, createServiceClient } from '@/lib/supabase/server'
import { POST } from '../route'

const mockCreateClient = vi.mocked(createClient)
const mockCreateServiceClient = vi.mocked(createServiceClient)

function mockAuth(
  user: { id: string; email: string | null } | null,
  rpcResult: { data?: unknown; error?: unknown } = { data: null, error: null }
) {
  const signOut = vi.fn().mockResolvedValue({ error: null })
  const rpc = vi.fn().mockResolvedValue(rpcResult)

  mockCreateClient.mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user } }),
      signOut,
      // A user without a verified factor: requireAuth asks the auth server
      // for every AAL1 session now that the step-up does not hang on the
      // NEXT_PUBLIC_REQUIRE_MFA flag.
      mfa: {
        listFactors: vi.fn().mockResolvedValue({ data: { all: [], totp: [], phone: [] }, error: null }),
      },
    },
    rpc,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any)

  return { rpc, signOut }
}

function mockServiceClient(blockers: { id: string; name: string }[] = []) {
  const updateUserById = vi.fn().mockResolvedValue({ data: {}, error: null })
  const adminSignOut = vi.fn().mockResolvedValue({ data: null, error: null })

  const chain = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockResolvedValue({
      data: blockers.map((b) => ({ companies: { id: b.id, name: b.name } })),
      error: null,
    }),
  }

  mockCreateServiceClient.mockReturnValue({
    from: vi.fn().mockReturnValue(chain),
    auth: {
      admin: {
        updateUserById,
        signOut: adminSignOut,
      },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any)

  return { updateUserById, adminSignOut }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  delete mailService.prepareGrantRevocation
  prepareConsentEnds.mockResolvedValue(null)
  later.tasks = []
})

describe('POST /api/account/delete', () => {
  it('returns 401 when unauthenticated', async () => {
    mockAuth(null)

    const req = createMockRequest('/api/account/delete', {
      method: 'POST',
      body: { confirm_email: 'u@example.com' },
    })
    const { status } = await parseJsonResponse(await POST(req))
    expect(status).toBe(401)
  })

  it('returns 400 when confirm_email does not match', async () => {
    mockAuth({ id: 'user-1', email: 'right@example.com' })

    const req = createMockRequest('/api/account/delete', {
      method: 'POST',
      body: { confirm_email: 'wrong@example.com' },
    })
    const { status, body } = await parseJsonResponse(await POST(req))
    expect(status).toBe(400)
    expect(body).toHaveProperty('error')
  })

  it('returns 409 with blockers when RPC raises P0001', async () => {
    mockAuth(
      { id: 'user-1', email: 'u@example.com' },
      { data: null, error: { code: 'P0001', message: 'blocked' } }
    )
    mockServiceClient([{ id: 'c1', name: 'Acme AB' }])

    const req = createMockRequest('/api/account/delete', {
      method: 'POST',
      body: { confirm_email: 'u@example.com' },
    })
    const { status, body } = await parseJsonResponse<{
      error: string
      blockers: { id: string; name: string }[]
    }>(await POST(req))

    expect(status).toBe(409)
    expect(body.blockers).toEqual([{ id: 'c1', name: 'Acme AB' }])
  })

  it('anonymizes, bans, and emits event on happy path', async () => {
    const { rpc } = mockAuth({ id: 'user-1', email: 'u@example.com' })
    const { updateUserById, adminSignOut } = mockServiceClient()

    const emitted: unknown[] = []
    eventBus.on('account.deleted', (payload) => {
      emitted.push(payload)
    })

    const req = createMockRequest('/api/account/delete', {
      method: 'POST',
      body: { confirm_email: 'u@example.com' },
    })
    const { status, body } = await parseJsonResponse<{ success: boolean }>(
      await POST(req)
    )

    expect(status).toBe(200)
    expect(body.success).toBe(true)

    expect(rpc).toHaveBeenCalledWith('anonymize_user_account', {
      target_user_id: 'user-1',
    })
    expect(updateUserById).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ ban_duration: expect.any(String) })
    )
    const updatePayload = updateUserById.mock.calls[0][1]
    // The route only bans. The email is cleared by the RPC, together with
    // the identities and sessions.
    expect(updatePayload).not.toHaveProperty('email')
    // Metadata is NOT wiped here: GoTrue merges metadata maps, so passing {}
    // was a no-op. The anonymize_user_account RPC scrubs auth.users directly
    // (migration 20260724150000).
    expect(updatePayload).not.toHaveProperty('user_metadata')
    expect(updatePayload).not.toHaveProperty('app_metadata')
    // auth.admin.signOut() takes a JWT, not a user id: sessions are deleted
    // by the RPC instead.
    expect(adminSignOut).not.toHaveBeenCalled()
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ userId: 'user-1' })
  })
})

/**
 * The erasure RPC shreds the stored mailbox tokens, which ends our copy of a
 * Gmail grant but not the grant at Google. So the grants are read before the
 * RPC and revoked after it, and only when it succeeded: a refused erasure
 * (the person still owns companies) must leave every mailbox working.
 */
describe('POST /api/account/delete: mailbox grants', () => {
  function prepared(steps: string[]) {
    const revoke = vi.fn(async () => {
      steps.push('revoke')
    })
    mailService.prepareGrantRevocation = vi.fn(async () => {
      steps.push('prepare')
      return { count: 2, revoke }
    })
    return revoke
  }

  function deleteRequest() {
    return createMockRequest('/api/account/delete', {
      method: 'POST',
      body: { confirm_email: 'u@example.com' },
    })
  }

  it('reads the grants before the erasure and revokes them after it succeeded', async () => {
    const steps: string[] = []
    const revoke = prepared(steps)
    const { rpc } = mockAuth({ id: 'user-1', email: 'u@example.com' })
    rpc.mockImplementation(async () => {
      steps.push('erase')
      return { data: null, error: null }
    })
    mockServiceClient()

    const { status } = await parseJsonResponse(await POST(deleteRequest()))

    expect(status).toBe(200)
    expect(mailService.prepareGrantRevocation).toHaveBeenCalledWith('user-1')
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(steps).toEqual(['prepare', 'erase', 'revoke'])
  })

  it('revokes nothing when the erasure is refused because companies are still owned', async () => {
    const revoke = prepared([])
    mockAuth({ id: 'user-1', email: 'u@example.com' }, { data: null, error: { code: 'P0001', message: 'blocked' } })
    mockServiceClient([{ id: 'c1', name: 'Acme AB' }])

    const { status } = await parseJsonResponse(await POST(deleteRequest()))

    expect(status).toBe(409)
    expect(revoke).not.toHaveBeenCalled()
  })

  it('revokes nothing when the erasure fails for any other reason', async () => {
    const revoke = prepared([])
    mockAuth({ id: 'user-1', email: 'u@example.com' }, { data: null, error: { code: 'XX000', message: 'boom' } })
    mockServiceClient()

    const { status } = await parseJsonResponse(await POST(deleteRequest()))

    expect(status).toBe(500)
    expect(revoke).not.toHaveBeenCalled()
  })

  it('reads nothing before the confirmation email matches', async () => {
    prepared([])
    mockAuth({ id: 'user-1', email: 'right@example.com' })

    const { status } = await parseJsonResponse(await POST(deleteRequest()))

    expect(status).toBe(400)
    expect(mailService.prepareGrantRevocation).not.toHaveBeenCalled()
  })

  it('still erases the account when the grants cannot be read', async () => {
    mailService.prepareGrantRevocation = vi.fn().mockRejectedValue(new Error('db down'))
    const { rpc } = mockAuth({ id: 'user-1', email: 'u@example.com' })
    mockServiceClient()

    const { status } = await parseJsonResponse(await POST(deleteRequest()))

    expect(status).toBe(200)
    expect(rpc).toHaveBeenCalledWith('anonymize_user_account', { target_user_id: 'user-1' })
  })

  it('answers success when Google cannot be reached: the erasure already happened', async () => {
    const revoke = prepared([])
    revoke.mockRejectedValue(new Error('network'))
    mockAuth({ id: 'user-1', email: 'u@example.com' })
    mockServiceClient()

    const { status } = await parseJsonResponse(await POST(deleteRequest()))

    expect(status).toBe(200)
  })
})

/**
 * The erasure removes the person's bank connections and the numbers their
 * consents were created with, and ends nothing at the banks: the consents are
 * read before the RPC, and ended after the answer only when it succeeded.
 */
describe('POST /api/account/delete: bank consents', () => {
  const deleteRequest = () => createMockRequest('/api/account/delete', { method: 'POST', body: { confirm_email: 'u@example.com' } })

  it('reads the consents before the erasure and ends them after the answer', async () => {
    const steps: string[] = []
    prepareConsentEnds.mockImplementation(async () => {
      steps.push('prepare')
      return async () => { steps.push('end') }
    })
    const { rpc } = mockAuth({ id: 'user-1', email: 'u@example.com' })
    rpc.mockImplementation(async () => {
      steps.push('erase')
      return { data: null, error: null }
    })
    mockServiceClient()

    const { status } = await parseJsonResponse(await POST(deleteRequest()))

    expect(status).toBe(200)
    expect(prepareConsentEnds).toHaveBeenCalledWith('user-1', expect.anything())
    expect(steps).toEqual(['prepare', 'erase'])
    for (const task of later.tasks) await task()
    expect(steps).toEqual(['prepare', 'erase', 'end'])
  })

  it('ends nothing when the erasure is refused', async () => {
    prepareConsentEnds.mockResolvedValue(vi.fn())
    mockAuth({ id: 'user-1', email: 'u@example.com' }, { data: null, error: { code: 'P0001', message: 'blocked' } })
    mockServiceClient([{ id: 'c1', name: 'Acme AB' }])

    expect((await parseJsonResponse(await POST(deleteRequest()))).status).toBe(409)
    expect(later.tasks).toEqual([])
  })

  it('erases the account all the same when the consents cannot be read or ended', async () => {
    prepareConsentEnds.mockRejectedValueOnce(new Error('db down'))
    const { rpc } = mockAuth({ id: 'user-1', email: 'u@example.com' })
    mockServiceClient()
    expect((await parseJsonResponse(await POST(deleteRequest()))).status).toBe(200)
    expect(rpc).toHaveBeenCalledWith('anonymize_user_account', { target_user_id: 'user-1' })
    expect(later.tasks).toEqual([])

    prepareConsentEnds.mockResolvedValueOnce(vi.fn().mockRejectedValue(new Error('network')))
    expect((await parseJsonResponse(await POST(deleteRequest()))).status).toBe(200)
    expect(later.tasks).toHaveLength(1)
    await expect(later.tasks[0]()).resolves.toBeUndefined()
  })
})
