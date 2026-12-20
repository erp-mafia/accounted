import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  bankIdSignupProof,
  hasForeignCredential,
  isUnadoptedPendingAccount,
  revokePendingIdentity,
  settlePendingBankIdLink,
  type VerifiedEmailLink,
} from '../pending-bankid'

function identity(provider: string) {
  return { provider } as unknown as NonNullable<
    Parameters<typeof hasForeignCredential>[0]['identities']
  >[number]
}

describe('hasForeignCredential', () => {
  it('is false for the shell a BankID signup makes (email identity, no password)', () => {
    expect(
      hasForeignCredential({
        identities: [identity('email')],
        app_metadata: { bankid_pending: true, has_password: false },
        email_confirmed_at: undefined,
      }),
    ).toBe(false)
  })

  it('is false when identities are absent altogether', () => {
    expect(hasForeignCredential({ app_metadata: {} })).toBe(false)
  })

  it('is true once a Google identity is attached', () => {
    expect(
      hasForeignCredential({
        identities: [identity('email'), identity('google')],
        app_metadata: { bankid_pending: true },
      }),
    ).toBe(true)
  })

  it('is true once the user has set a password themselves', () => {
    expect(
      hasForeignCredential({
        identities: [identity('email')],
        app_metadata: { bankid_pending: true, has_password: true },
      }),
    ).toBe(true)
  })
})

describe('isUnadoptedPendingAccount', () => {
  it('is true only while the address is unconfirmed and no foreign credential exists', () => {
    expect(
      isUnadoptedPendingAccount({
        identities: [identity('email')],
        app_metadata: { bankid_pending: true, has_password: false },
        email_confirmed_at: undefined,
      }),
    ).toBe(true)
  })

  it('is false once the address was confirmed by any means', () => {
    // A confirmed account is never deleted on re-signup, even without a
    // foreign credential: somebody has signed in to it and may have data.
    expect(
      isUnadoptedPendingAccount({
        identities: [identity('email')],
        app_metadata: { bankid_linked: true },
        email_confirmed_at: '2026-08-01T00:00:00Z',
      }),
    ).toBe(false)
  })

  it('is false when a foreign credential exists even if unconfirmed', () => {
    expect(
      isUnadoptedPendingAccount({
        identities: [identity('email')],
        app_metadata: { has_password: true },
        email_confirmed_at: undefined,
      }),
    ).toBe(false)
  })
})

describe('revokePendingIdentity', () => {
  const updateUserById = vi.fn()
  const { supabase: tables, calls, setTable, reset } = createTableMockSupabase()
  const supabase = { from: tables.from, auth: { admin: { updateUserById } } } as unknown as SupabaseClient

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    updateUserById.mockResolvedValue({ data: {}, error: null })
  })

  it('deletes only unverified rows for the user and drops bankid_pending, keeping the rest of app_metadata', async () => {
    const ok = await revokePendingIdentity(supabase, 'user-1', {
      bankid_pending: true,
      has_password: true,
      provider: 'email',
    })

    expect(ok).toBe(true)
    expect(tables.from.mock.calls).toEqual([['bankid_identities']])
    expect(calls.map((c) => c.method)).toEqual(['delete', 'eq', 'is'])
    expect(calls[1].args).toEqual(['user_id', 'user-1'])
    expect(calls[2].args).toEqual(['email_verified_at', null])
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { bankid_pending: null, has_password: true, provider: 'email' },
    })
    // Never grants the MFA exemption on the way out.
    const written = updateUserById.mock.calls[0][1].app_metadata as Record<string, unknown>
    expect(written.bankid_linked).toBeUndefined()
  })

  it('returns false and leaves app_metadata alone when the delete fails', async () => {
    setTable('bankid_identities', { error: { code: 'XX000', message: 'boom' } })

    const ok = await revokePendingIdentity(supabase, 'user-1', { bankid_pending: true })

    expect(ok).toBe(false)
    expect(updateUserById).not.toHaveBeenCalled()
  })

  it('tolerates missing prior metadata', async () => {
    const ok = await revokePendingIdentity(supabase, 'user-1', undefined)

    expect(ok).toBe(true)
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { bankid_pending: null },
    })
  })
})

describe('settlePendingBankIdLink', () => {
  const getUserById = vi.fn()
  const updateUserById = vi.fn()
  const { supabase: tables, calls, setTable, reset } = createTableMockSupabase()
  const service = vi.fn(
    () => ({ from: tables.from, auth: { admin: { getUserById, updateUserById } } }) as unknown as SupabaseClient,
  )
  const writes = () => calls.map((c) => c.method).filter((m) => m === 'update' || m === 'delete')

  /** The account as the auth server has it right after the signup's own mail was clicked. */
  const account = {
    id: 'user-1',
    email_confirmed_at: '2026-12-20T10:00:00.100Z',
    identities: [{ provider: 'email' }],
    app_metadata: { bankid_pending: true, has_password: false },
  }
  const ownMail = (over: Partial<VerifiedEmailLink> = {}): VerifiedEmailLink => ({
    tokenHash: 'token-1',
    type: 'magiclink',
    proof: bankIdSignupProof('user-1', 'token-1'),
    ...over,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-key')
    reset()
    setTable('bankid_identities', { data: [{ id: 'identity-1' }] })
    getUserById.mockResolvedValue({ data: { user: account }, error: null })
    updateUserById.mockResolvedValue({ data: {}, error: null })
  })

  it("promotes on the click in the signup's own mail", async () => {
    await settlePendingBankIdLink(service, account, ownMail())

    expect(writes()).toEqual(['update'])
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_linked: true, bankid_pending: null },
    })
  })

  it.each<[string, () => VerifiedEmailLink | null]>([
    ['a sign-in without an emailed link', () => null],
    ['a link without a proof', () => ownMail({ proof: null })],
    ['an empty proof', () => ownMail({ proof: '' })],
    ['a malformed proof', () => ownMail({ proof: 'not-a-proof' })],
    ['the proof of another token', () => ownMail({ proof: bankIdSignupProof('user-1', 'token-2') })],
    ['the proof of another signup', () => ownMail({ proof: bankIdSignupProof('user-2', 'token-1') })],
    ['a signup confirmation', () => ownMail({ type: 'signup' })],
    ['an invitation', () => ownMail({ type: 'invite' })],
    ['a password reset', () => ownMail({ type: 'recovery' })],
  ])('drops the pending link on %s', async (_case, link) => {
    await settlePendingBankIdLink(service, account, link())

    expect(writes()).toEqual(['delete'])
    expect(updateUserById).toHaveBeenCalledTimes(1)
    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_pending: null },
    })
  })

  it.each<[string, Record<string, unknown>]>([
    ['has a Google identity', { identities: [{ provider: 'google' }] }],
    ['has a password the user set', { app_metadata: { bankid_pending: true, has_password: true } }],
  ])('drops the pending link on the own mail too when the account %s', async (_case, over) => {
    getUserById.mockResolvedValue({ data: { user: { ...account, ...over } }, error: null })

    await settlePendingBankIdLink(service, account, ownMail())

    expect(writes()).toEqual(['delete'])
    expect(updateUserById.mock.calls[0][1].app_metadata.bankid_linked).toBeUndefined()
  })

  it('links nothing when no pending row is left', async () => {
    setTable('bankid_identities', { data: [] })

    await settlePendingBankIdLink(service, account, ownMail())

    expect(updateUserById).toHaveBeenCalledWith('user-1', {
      app_metadata: { has_password: false, bankid_pending: null },
    })
  })

  it('opens no service client for an account without a pending link', async () => {
    await settlePendingBankIdLink(service, { id: 'user-1', app_metadata: { provider: 'email' } }, null)

    expect(service).not.toHaveBeenCalled()
  })

  it('promotes nothing when the account cannot be read', async () => {
    getUserById.mockResolvedValue({ data: null, error: { message: 'boom' } })

    await settlePendingBankIdLink(service, account, ownMail())

    expect(writes()).toEqual([])
    expect(updateUserById).not.toHaveBeenCalled()
  })
})
