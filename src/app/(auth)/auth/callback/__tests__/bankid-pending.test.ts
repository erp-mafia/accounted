/**
 * Pending BankID identities at /auth/callback (security audit 2026-09).
 *
 * The BankID signup leaves the auth user unconfirmed with
 * app_metadata.bankid_pending and a bankid_identities row whose
 * email_verified_at is NULL. Clicking the signup's own confirmation mail lands
 * here: the identity is promoted (email_verified_at set, bankid_linked granted,
 * flag removed). Every other way into the account drops the pending link
 * instead. The rules themselves: lib/auth/__tests__/pending-bankid.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const verifyOtp = vi.fn()
const exchangeCodeForSession = vi.fn()
const getUserById = vi.fn()
const updateUserById = vi.fn()

/** Every builder call on the service client, in order: { table, method, args }. */
const serviceCalls: Array<{ table: string; method: string; args: unknown[] }> = []
let writeResult: { data?: unknown; error: unknown } = { error: null }

function serviceChain(table: string): unknown {
  const handler: ProxyHandler<object> = {
    get(_t, prop) {
      if (prop === 'then') {
        return (resolve: (v: unknown) => void) => resolve(writeResult)
      }
      return (...args: unknown[]) => {
        serviceCalls.push({ table, method: String(prop), args })
        return serviceChain(table)
      }
    },
  }
  return new Proxy({}, handler)
}

// The SSR client is created twice per confirmation: once with the anon key
// (verifyOtp, getUser) and once with the service-role key (bankid_identities,
// auth.admin). Route by key so the test sees exactly what each one did.
vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn((_url: string, key: string) => {
    if (key === 'service-role-key') {
      return {
        from: vi.fn((table: string) => serviceChain(table)),
        auth: { admin: { getUserById, updateUserById } },
      }
    }
    const chain: Record<string, ReturnType<typeof vi.fn>> = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      maybeSingle: vi.fn().mockResolvedValue({ data: { team_id: 'team-1' }, error: null }),
    }
    return {
      auth: {
        verifyOtp,
        exchangeCodeForSession,
        getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } } }),
        mfa: {
          getAuthenticatorAssuranceLevel: vi.fn().mockResolvedValue({ data: null }),
        },
      },
      from: vi.fn(() => chain),
      rpc: vi.fn(),
    }
  }),
}))

vi.mock('@/lib/auth/invite-tokens', () => ({ hashInviteToken: vi.fn() }))
vi.mock('@/lib/company/pending-invites', () => ({
  acceptPendingTeamInviteByToken: vi.fn().mockResolvedValue({ status: 'invalid' }),
}))
vi.mock('@/lib/company/landing-server', () => ({
  resolveLandingDestination: vi.fn().mockResolvedValue('/'),
}))

import { NextRequest } from 'next/server'
import { bankIdSignupProof } from '@/lib/auth/pending-bankid'
import { GET } from '../route'
import { clickEmailLink } from './click-email-link'

const pendingUser = {
  id: 'user-1',
  email: 'typed@example.com',
  email_confirmed_at: '2026-12-20T10:00:00.100Z',
  identities: [{ provider: 'email' }],
  app_metadata: { bankid_pending: true, has_password: false },
}

/**
 * Open an emailed link and press the confirm button. `proof` is what the
 * BankID signup's own mail carries; no other mail has it.
 */
function click(type: string, { next, proof }: { next?: string; proof?: string } = {}) {
  const url = new URL('http://localhost:3000/auth/callback')
  url.searchParams.set('token_hash', 'abc')
  url.searchParams.set('type', type)
  if (next) url.searchParams.set('next', next)
  if (proof) url.searchParams.set('proof', proof)
  return clickEmailLink(url)
}

const clickOwnMail = () => click('magiclink', { proof: bankIdSignupProof('user-1', 'abc') })

function identityWrites() {
  return serviceCalls.filter((c) => c.table === 'bankid_identities')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-key')
  serviceCalls.length = 0
  writeResult = { data: [{ id: 'identity-1' }], error: null }
  getUserById.mockResolvedValue({ data: { user: pendingUser }, error: null })
  updateUserById.mockResolvedValue({ data: {}, error: null })
})

describe('/auth/callback: pending BankID identity', () => {
  it('promotes the identity when the BankID holder clicks the confirmation mail', async () => {
    verifyOtp.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })

    const response = await clickOwnMail()

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('http://localhost:3000/')

    // Promotion, scoped to this user's unverified row.
    const writes = identityWrites()
    expect(writes.map((c) => c.method)).toEqual(['update', 'eq', 'is', 'select'])
    const [payload] = writes[0].args as [Record<string, unknown>]
    expect(typeof payload.email_verified_at).toBe('string')
    expect(writes[1].args).toEqual(['user_id', 'user-1'])
    expect(writes[2].args).toEqual(['email_verified_at', null])

    // Only now does the account get the MFA exemption; the flag goes away.
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_linked: true, bankid_pending: null },
    })
  })

  it('does nothing for a confirmation without the bankid_pending flag (ordinary signups cost nothing)', async () => {
    verifyOtp.mockResolvedValue({
      data: { user: { id: 'user-1', app_metadata: { provider: 'email' } }, session: {} },
      error: null,
    })

    await click('signup')

    expect(identityWrites()).toHaveLength(0)
    expect(getUserById).not.toHaveBeenCalled()
    expect(updateUserById).not.toHaveBeenCalled()
  })

  it('does nothing when the OTP was rejected', async () => {
    verifyOtp.mockResolvedValue({ data: { user: null }, error: { message: 'expired' } })

    const response = await click('magiclink')

    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/login?error=auth_error&flow=signup',
    )
    expect(identityWrites()).toHaveLength(0)
    expect(updateUserById).not.toHaveBeenCalled()
  })

  it.each(['signup', 'magiclink', 'email', 'invite'])('drops the pending link on any other mail: %s', async (type) => {
    verifyOtp.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })

    const response = await click(type)

    // The sign-in itself goes through.
    expect(response.headers.get('location')).not.toContain('error=')
    expect(identityWrites().map((c) => c.method)).toEqual(['delete', 'eq', 'is'])
    expect(updateUserById).toHaveBeenCalledTimes(1)
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_pending: null },
    })
  })

  it('drops the pending link on a code exchange (Google, or a link the auth server verified itself)', async () => {
    exchangeCodeForSession.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })

    const response = await GET(new NextRequest('http://localhost:3000/auth/callback?code=c-1&flow=oauth'))

    expect(response.headers.get('location')).toBe('http://localhost:3000/')
    expect(identityWrites().map((c) => c.method)).toEqual(['delete', 'eq', 'is'])
  })

  it('revokes instead of promoting when the link is a password reset (address owner adopting via forgot-password)', async () => {
    verifyOtp.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })

    const response = await click('recovery', { next: '/reset-password' })

    // The recovery flow itself is untouched.
    expect(response.headers.get('location')).toBe('http://localhost:3000/reset-password')

    const writes = identityWrites()
    expect(writes.map((c) => c.method)).toEqual(['delete', 'eq', 'is'])
    expect(writes[1].args).toEqual(['user_id', 'user-1'])
    expect(writes[2].args).toEqual(['email_verified_at', null])
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_pending: null },
    })
    // Never the MFA exemption.
    const written = updateUserById.mock.calls[0][1].app_metadata as Record<string, unknown>
    expect(written.bankid_linked).toBeUndefined()
  })

  it('revokes when the account already carries a Google identity, even on a confirmation link', async () => {
    // The victim signed in with Google first; the BankID holder's stale
    // confirmation click must not attach their BankID to the victim's account.
    verifyOtp.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })
    getUserById.mockResolvedValue({
      data: {
        user: {
          ...pendingUser,
          identities: [{ provider: 'email' }, { provider: 'google' }],
        },
      },
      error: null,
    })

    await clickOwnMail()

    const writes = identityWrites()
    expect(writes.map((c) => c.method)).toContain('delete')
    expect(writes.map((c) => c.method)).not.toContain('update')
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_pending: null },
    })
  })

  it('revokes when the user has set a password themselves', async () => {
    verifyOtp.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })
    getUserById.mockResolvedValue({
      data: { user: { ...pendingUser, app_metadata: { bankid_pending: true, has_password: true } } },
      error: null,
    })

    await clickOwnMail()

    expect(identityWrites().map((c) => c.method)).toContain('delete')
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: true, bankid_pending: null },
    })
  })

  it('only clears the stale flag when no pending row is left', async () => {
    writeResult = { data: [], error: null }
    verifyOtp.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })

    await clickOwnMail()

    const methods = identityWrites().map((c) => c.method)
    expect(methods).not.toContain('delete')
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_pending: null },
    })
  })

  it('leaves the identity pending (safe state) and still redirects when the promotion write fails', async () => {
    verifyOtp.mockResolvedValue({ data: { user: pendingUser, session: {} }, error: null })
    writeResult = { error: { message: 'boom' } }

    const response = await clickOwnMail()

    expect(response.status).toBe(303)
    expect(updateUserById).not.toHaveBeenCalled()
  })
})
