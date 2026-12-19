import { describe, it, expect, beforeEach, vi } from 'vitest'

// Stub the supabase service-role client so token-store doesn't need real env.
vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(),
  })),
}))

import { getTokens } from '../lib/token-store'

const fakeSupabase = {} as never

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key'
  process.env.SKATTEVERKET_TOKEN_ENCRYPTION_KEY = 'test-encryption-key'
  vi.restoreAllMocks()
})

async function mockSelectReturning(row: unknown) {
  const { createClient } = await import('@supabase/supabase-js')
  // getTokens chains .eq('user_id', …).eq('company_id', …).maybeSingle():
  // a self-referencing eq keeps the chain length out of the mock's contract.
  const eqChain: { eq: ReturnType<typeof vi.fn>; maybeSingle: ReturnType<typeof vi.fn> } = {
    eq: vi.fn(() => eqChain),
    maybeSingle: vi.fn(async () => row),
  }
  ;(createClient as unknown as { mockReturnValue: (v: unknown) => void }).mockReturnValue({
    from: vi.fn(() => ({
      select: vi.fn(() => eqChain),
    })),
  })
}

describe('getTokens', () => {
  it('returns null when no row exists (NOT_CONNECTED state)', async () => {
    await mockSelectReturning({ data: null, error: null })
    // Module-level _serviceClient cache means we need a fresh import after
    // mock changes. Use vitest's resetModules to force re-import.
    vi.resetModules()
    const { getTokens: fresh } = await import('../lib/token-store')
    const result = await fresh(fakeSupabase, 'user-1', 'comp-1')
    expect(result).toBeNull()
  })

  it('throws a failed read with its SQLSTATE instead of answering not connected', async () => {
    await mockSelectReturning({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    vi.resetModules()
    const { getTokens: fresh, getTokenHealth } = await import('../lib/token-store')
    await expect(fresh(fakeSupabase, 'user-1', 'comp-1')).rejects.toMatchObject({ code: '57014' })
    await expect(getTokenHealth(fakeSupabase, 'user-1', 'comp-1')).rejects.toMatchObject({ code: '57014' })
  })

  it('throws TOKEN_CORRUPTED when stored ciphertext cannot be decrypted', async () => {
    // Arrange: the row exists but its access_token is not valid AES-256-GCM
    // ciphertext (e.g. encryption key was rotated). With vi.resetModules()
    // the SkatteverketAuthError class identity diverges across re-imports,
    // so we assert by .name + .code instead of instanceof.
    await mockSelectReturning({
      data: {
        id: 'row-corrupt',
        access_token: 'this-is-not-valid-base64url-ciphertext',
        refresh_token: null,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        refresh_count: 4,
        scope: 'momsdeklaration',
        created_at: new Date().toISOString(),
      },
      error: null,
    })
    vi.resetModules()
    const { getTokens: fresh } = await import('../lib/token-store')

    try {
      await fresh(fakeSupabase, 'user-1', 'comp-1')
      expect.fail('expected throw')
    } catch (e) {
      const err = e as { name: string; code: string; message: string; tokenRow?: unknown }
      expect(err.name).toBe('SkatteverketAuthError')
      expect(err.code).toBe('TOKEN_CORRUPTED')
      expect(err.message).toMatch(/BankID/)
      // The verdict is about this row: a flag cannot land on a row stored after it.
      expect(err.tokenRow).toEqual({ userId: 'user-1', version: { rowId: 'row-corrupt', refreshCount: 4 } })
    }
  })
})

// The scope Skatteverket granted, read before an Inkomstdeklaration 2-4 call
// so a token without inkforetag is refused with words, not a 403.
describe('getStoredScope', () => {
  async function freshWithRow(row: unknown) {
    await mockSelectReturning(row)
    vi.resetModules()
    return (await import('../lib/token-store')).getStoredScope
  }

  it('answers the granted scope as stored', async () => {
    const read = await freshWithRow({ data: { scope: 'momsdeklaration inkforetag' }, error: null })
    await expect(read('user-1', 'comp-1')).resolves.toBe('momsdeklaration inkforetag')
  })

  it('answers null when there is no row or nothing was recorded', async () => {
    const none = await freshWithRow({ data: null, error: null })
    await expect(none('user-1', 'comp-1')).resolves.toBeNull()
    const blank = await freshWithRow({ data: { scope: ' ' }, error: null })
    await expect(blank('user-1', 'comp-1')).resolves.toBeNull()
  })

  it('throws when the row could not be read: "could not check" is not "no scope"', async () => {
    const failing = await freshWithRow({ data: null, error: { message: 'connection reset' } })
    await expect(failing('user-1', 'comp-1')).rejects.toThrow(/connection reset/)
  })
})

// Export-ensure: getTokens itself is the only exported symbol we need to
// verify the new behavior. The full storeTokens flow (DELETE+INSERT, SELECT
// failure handling per commit 8865f61) is exercised by integration tests
// against pg-real and not duplicated here.
void getTokens
