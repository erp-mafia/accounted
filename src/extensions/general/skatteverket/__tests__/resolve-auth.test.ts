/**
 * resolveReadAuth preference matrix: system credentials when the flag is on
 * and the grant is verified; the company's user token otherwise; explicit
 * no_token / needs_reconsent outcomes for the crons' quiet buckets.
 *
 * Token rows are per (user, company): the caller's own row wins when it
 * exists, any other member's active row serves otherwise (#1673), and two
 * connected members must never degrade to "nobody connected".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGetConnection = vi.fn()
const mockGetConnectionOrThrow = vi.fn()
const mockKeepRowsOnCurrentOrgNumber = vi.fn()
vi.mock('../lib/connection-store', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    getConnection: (...a: unknown[]) => mockGetConnection(...a),
    getConnectionOrThrow: (...a: unknown[]) => mockGetConnectionOrThrow(...a),
    keepRowsOnCurrentOrgNumber: (...a: unknown[]) => mockKeepRowsOnCurrentOrgNumber(...a),
    keepRowsOnCurrentOrgNumberOrThrow: (...a: unknown[]) => mockKeepRowsOnCurrentOrgNumber(...a),
  }
})

const mockMode = vi.fn()
const mockConfigured = vi.fn()
vi.mock('../lib/system-auth/config', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    getSystemAuthMode: () => mockMode(),
    isSystemAuthConfigured: () => mockConfigured(),
  }
})

import {
  resolveReadAuth,
  resolveUserReadAuth,
  hasVerifiedGrant,
  hasOmbudReadAccess,
  hasOmbudReadAccessOrThrow,
  findCompanyTokenUser,
  findCompanyTokenUserOrThrow,
} from '../lib/resolve-auth'
import type { SupabaseClient } from '@supabase/supabase-js'

type TokenRow = { user_id: string; status: string; created_at?: string }

/**
 * Chain stub for the company token lookup: `.select().eq().order()` resolves
 * to the given rows, already in created_at DESC order (the DB does the
 * ordering; the resolver only picks). Pass a single row for the one-member
 * case, an array for several members, null for no rows.
 *
 * company_members answers `.select().in().order().order().range()` with
 * `members` (default: every user with a token row is still a member of
 * company-1), or with `membersError`.
 */
function makeSupabase(
  tokenRows: TokenRow | TokenRow[] | null,
  opts: { error?: { message: string }; members?: string[]; membersError?: { message: string } } = {},
) {
  const rows = tokenRows === null ? [] : Array.isArray(tokenRows) ? tokenRows : [tokenRows]
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq']) {
    chain[m] = vi.fn(() => chain)
  }
  chain.order = vi.fn().mockResolvedValue(
    opts.error ? { data: null, error: opts.error } : { data: rows, error: null },
  )
  // Regression guard for #1673: the company lookup must never go through
  // maybeSingle(), which errors as soon as two members have connected.
  chain.maybeSingle = vi.fn(() => {
    throw new Error('maybeSingle() must not be used for the company token lookup')
  })
  const members = opts.members ?? rows.map((row) => row.user_id)
  const membersChain: Record<string, unknown> = {}
  for (const m of ['select', 'in', 'order']) {
    membersChain[m] = vi.fn(() => membersChain)
  }
  membersChain.range = vi.fn().mockResolvedValue(
    opts.membersError
      ? { data: null, error: opts.membersError }
      : { data: members.map((user_id) => ({ company_id: 'company-1', user_id })), error: null },
  )
  return {
    from: vi.fn((table: string) => (table === 'company_members' ? membersChain : chain)),
    _chain: chain,
    _members: membersChain,
  } as unknown as SupabaseClient & {
    _chain: Record<string, ReturnType<typeof vi.fn>>
    _members: Record<string, ReturnType<typeof vi.fn>>
  }
}

const GRANTED_CONNECTION = {
  status: 'verified',
  lasombud_status: 'granted',
  moms_ombud_status: 'granted',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockMode.mockReturnValue('off')
  mockConfigured.mockReturnValue(false)
  // The company still answers for the row's org number unless a test says otherwise.
  mockKeepRowsOnCurrentOrgNumber.mockImplementation(async (rows: unknown[]) => rows)
})

describe('resolveReadAuth', () => {
  it('mode off -> user token by company lookup (pre-hybrid behavior)', async () => {
    const supabase = makeSupabase({ user_id: 'user-1', status: 'active' })
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toMatchObject({ ok: true, source: 'user', tokenUserId: 'user-1' })
    expect(mockGetConnection).not.toHaveBeenCalled()
  })

  it('mode on + verified grant -> system auth', async () => {
    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(true)
    mockGetConnection.mockResolvedValue(GRANTED_CONNECTION)

    const supabase = makeSupabase({ user_id: 'user-1', status: 'active' })
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })

    expect(result).toMatchObject({ ok: true, source: 'system', tokenUserId: 'user-1' })
    if (result.ok) expect(result.auth).toEqual({ mode: 'system' })
  })

  it('mode on but grant denied -> falls back to user token', async () => {
    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(true)
    mockGetConnection.mockResolvedValue({
      ...GRANTED_CONNECTION,
      lasombud_status: 'denied',
      status: 'partial',
    })

    const supabase = makeSupabase({ user_id: 'user-1', status: 'active' })
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toMatchObject({ ok: true, source: 'user' })
  })

  it('mode on but unconfigured -> never consults the connection table', async () => {
    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(false)

    const supabase = makeSupabase({ user_id: 'user-1', status: 'active' })
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toMatchObject({ ok: true, source: 'user' })
    expect(mockGetConnection).not.toHaveBeenCalled()
  })

  it('shadow mode never selects system auth', async () => {
    mockMode.mockReturnValue('shadow')
    mockConfigured.mockReturnValue(true)
    mockGetConnection.mockResolvedValue(GRANTED_CONNECTION)

    const supabase = makeSupabase({ user_id: 'user-1', status: 'active' })
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toMatchObject({ ok: true, source: 'user' })
  })

  it('explicit userId with no company row at all -> no_token (no longer short-circuits to the caller)', async () => {
    const supabase = makeSupabase(null)
    const result = await resolveReadAuth(supabase, 'company-1', {
      requires: 'moms_ombud',
      userId: 'user-9',
    })
    expect(result).toEqual({ ok: false, reason: 'no_token' })
  })

  it('orders the company lookup by created_at desc and filters by company', async () => {
    const supabase = makeSupabase({ user_id: 'user-1', status: 'active' })
    await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(supabase._chain.eq).toHaveBeenCalledWith('company_id', 'company-1')
    expect(supabase._chain.order).toHaveBeenCalledWith('created_at', { ascending: false })
  })

  it('lookup error -> no_token (never throws into the caller)', async () => {
    const supabase = makeSupabase(null, { error: { message: 'boom' } })
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toEqual({ ok: false, reason: 'no_token' })
  })

  it('no token row -> no_token', async () => {
    const supabase = makeSupabase(null)
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toEqual({ ok: false, reason: 'no_token' })
  })

  it('needs_reconsent row -> needs_reconsent', async () => {
    const supabase = makeSupabase({ user_id: 'user-1', status: 'needs_reconsent' })
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toEqual({ ok: false, reason: 'needs_reconsent' })
  })
})

describe('resolveUserReadAuth', () => {
  it('ignores a verified ombud grant: reads no role covers stay on the member token', async () => {
    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(true)
    mockGetConnection.mockResolvedValue(GRANTED_CONNECTION)

    const supabase = makeSupabase({ user_id: 'user-1', status: 'active' })
    const result = await resolveUserReadAuth(supabase, 'company-1', { userId: 'user-1' })

    expect(result).toMatchObject({ ok: true, source: 'user', tokenUserId: 'user-1' })
    if (result.ok) expect(result.auth).toMatchObject({ mode: 'user', userId: 'user-1', companyId: 'company-1' })
    expect(mockGetConnection).not.toHaveBeenCalled()
  })

  it('no token row -> no_token, even with a verified ombud grant', async () => {
    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(true)
    mockGetConnection.mockResolvedValue(GRANTED_CONNECTION)

    const result = await resolveUserReadAuth(makeSupabase(null), 'company-1')
    expect(result).toEqual({ ok: false, reason: 'no_token' })
  })
})

describe('resolveReadAuth: two members of the same company (#1673)', () => {
  const A = 'user-a'
  const B = 'user-b'
  const NEWER = '2026-08-18T10:00:00Z'
  const OLDER = '2026-08-18T09:00:00Z'

  it('one connects, both read: the member who never connected resolves the connected token', async () => {
    const supabase = makeSupabase({ user_id: A, status: 'active', created_at: NEWER })

    const asA = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud', userId: A })
    expect(asA).toMatchObject({ ok: true, source: 'user', tokenUserId: A })

    const asB = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud', userId: B })
    expect(asB).toMatchObject({ ok: true, source: 'user', tokenUserId: A })
    // The auth handed to skvRequest carries the token OWNER: the refresh
    // writes back to A's row, never to B's (missing) one.
    if (asB.ok) expect(asB.auth).toEqual({ mode: 'user', supabase, userId: A, companyId: 'company-1' })
  })

  it('both connect, both read: each member gets their own token, nobody degrades to no_token', async () => {
    const supabase = makeSupabase([
      { user_id: B, status: 'active', created_at: NEWER },
      { user_id: A, status: 'active', created_at: OLDER },
    ])

    const asA = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud', userId: A })
    expect(asA).toMatchObject({ ok: true, tokenUserId: A })

    const asB = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud', userId: B })
    expect(asB).toMatchObject({ ok: true, tokenUserId: B })
  })

  it('both connect, background read (no caller): the most recently issued row wins', async () => {
    const supabase = makeSupabase([
      { user_id: B, status: 'active', created_at: NEWER },
      { user_id: A, status: 'active', created_at: OLDER },
    ])
    const result = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })
    expect(result).toMatchObject({ ok: true, tokenUserId: B })
  })

  it('goes on to the next connection when Skatteverket has refused the newest one, and ends when all are refused', async () => {
    const supabase = makeSupabase([
      { user_id: B, status: 'active', created_at: NEWER },
      { user_id: A, status: 'active', created_at: OLDER },
    ])
    expect(await resolveUserReadAuth(supabase, 'company-1', { exceptUserIds: [B] })).toMatchObject({ ok: true, tokenUserId: A })
    expect(await resolveUserReadAuth(supabase, 'company-1', { exceptUserIds: [B, A] })).toEqual({ ok: false, reason: 'no_token' })
  })

  it('a dead own row does not shadow another member\'s live token', async () => {
    const supabase = makeSupabase([
      { user_id: B, status: 'needs_reconsent', created_at: NEWER },
      { user_id: A, status: 'active', created_at: OLDER },
    ])
    const asB = await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud', userId: B })
    expect(asB).toMatchObject({ ok: true, tokenUserId: A })
  })

  it('every row flagged needs_reconsent -> needs_reconsent (own row reported when present)', async () => {
    const supabase = makeSupabase([
      { user_id: A, status: 'needs_reconsent', created_at: NEWER },
      { user_id: B, status: 'needs_reconsent', created_at: OLDER },
    ])
    expect(await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud', userId: B })).toEqual({
      ok: false,
      reason: 'needs_reconsent',
    })
    expect(await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })).toEqual({
      ok: false,
      reason: 'needs_reconsent',
    })
  })

  it('system mode keeps the caller as notification recipient, falls back to the token owner', async () => {
    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(true)
    mockGetConnection.mockResolvedValue(GRANTED_CONNECTION)
    const supabase = makeSupabase({ user_id: A, status: 'active', created_at: NEWER })

    expect(
      await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud', userId: B }),
    ).toMatchObject({ ok: true, source: 'system', tokenUserId: B })
    expect(await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })).toMatchObject({
      ok: true,
      source: 'system',
      tokenUserId: A,
    })
  })
})

describe('findCompanyTokenUser', () => {
  it('returns null for a company with no rows', async () => {
    expect(await findCompanyTokenUser(makeSupabase(null), 'company-1')).toBeNull()
  })

  it('prefers the given user, then active status, then recency', async () => {
    const supabase = makeSupabase([
      { user_id: 'user-c', status: 'needs_reconsent', created_at: '3' },
      { user_id: 'user-b', status: 'active', created_at: '2' },
      { user_id: 'user-a', status: 'active', created_at: '1' },
    ])
    expect(await findCompanyTokenUser(supabase, 'company-1')).toEqual({
      userId: 'user-b',
      needsReconsent: false,
      createdAt: '2',
    })
    expect(await findCompanyTokenUser(supabase, 'company-1', { preferUserId: 'user-a' })).toEqual({
      userId: 'user-a',
      needsReconsent: false,
      createdAt: '1',
    })
    // Preferring a user whose row is dead still yields the live row.
    expect(await findCompanyTokenUser(supabase, 'company-1', { preferUserId: 'user-c' })).toEqual({
      userId: 'user-b',
      needsReconsent: false,
      createdAt: '2',
    })
  })
})

describe('findCompanyTokenUser: a member who left the company', () => {
  const ROWS: TokenRow[] = [
    { user_id: 'user-left', status: 'active', created_at: '2' },
    { user_id: 'user-a', status: 'active', created_at: '1' },
  ]

  it("never serves the company's reads: the newest row of someone still in it does", async () => {
    const supabase = makeSupabase(ROWS, { members: ['user-a'] })
    expect(await findCompanyTokenUser(supabase, 'company-1')).toMatchObject({ userId: 'user-a' })
    // Also when their id is the one passed (a stored or remembered user id).
    expect(await findCompanyTokenUser(supabase, 'company-1', { preferUserId: 'user-left' })).toMatchObject({
      userId: 'user-a',
    })
    expect(supabase._members.in).toHaveBeenCalledWith('company_id', ['company-1'])
  })

  it('with nobody left who connected, the company has no token: no_token for user reads, no recipient on system reads', async () => {
    const supabase = makeSupabase([ROWS[0]], { members: ['user-a'] })
    expect(await findCompanyTokenUser(supabase, 'company-1')).toBeNull()
    expect(await resolveUserReadAuth(supabase, 'company-1')).toEqual({ ok: false, reason: 'no_token' })

    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(true)
    mockGetConnection.mockResolvedValue(GRANTED_CONNECTION)
    expect(await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })).toMatchObject({
      ok: true,
      source: 'system',
      tokenUserId: null,
    })
  })

  it('a failed membership read answers null, as a failed token read does, and never throws', async () => {
    const supabase = makeSupabase(ROWS, { membersError: { message: 'boom' } })
    expect(await findCompanyTokenUser(supabase, 'company-1')).toBeNull()
    expect(await resolveReadAuth(supabase, 'company-1', { requires: 'lasombud' })).toEqual({
      ok: false,
      reason: 'no_token',
    })
  })

  it('the OrThrow form throws on a failed token or membership read; null still means nobody connected', async () => {
    await expect(
      findCompanyTokenUserOrThrow(makeSupabase(null, { error: { message: 'statement timeout' } }), 'company-1'),
    ).rejects.toThrow(/statement timeout/)
    await expect(
      findCompanyTokenUserOrThrow(makeSupabase(ROWS, { membersError: { message: 'boom' } }), 'company-1'),
    ).rejects.toThrow()
    expect(await findCompanyTokenUserOrThrow(makeSupabase(null), 'company-1')).toBeNull()
  })

  it('a company without token rows never reads its members', async () => {
    const supabase = makeSupabase(null)
    expect(await findCompanyTokenUser(supabase, 'company-1')).toBeNull()
    expect(supabase.from).not.toHaveBeenCalledWith('company_members')
  })
})

describe('hasVerifiedGrant', () => {
  it('requires both the grant and a verified/partial aggregate status', async () => {
    mockGetConnection.mockResolvedValue({
      status: 'revoked',
      lasombud_status: 'granted',
      moms_ombud_status: 'unknown',
    })
    expect(await hasVerifiedGrant('company-1', 'lasombud')).toBe(false)

    mockGetConnection.mockResolvedValue({
      status: 'partial',
      lasombud_status: 'granted',
      moms_ombud_status: 'denied',
    })
    expect(await hasVerifiedGrant('company-1', 'lasombud')).toBe(true)
    expect(await hasVerifiedGrant('company-1', 'moms_ombud')).toBe(false)
  })

  it('returns false when no connection row exists', async () => {
    mockGetConnection.mockResolvedValue(null)
    expect(await hasVerifiedGrant('company-1', 'lasombud')).toBe(false)
  })

  it('returns false once the company answers for another org number than the grant was verified on', async () => {
    mockGetConnection.mockResolvedValue({ ...GRANTED_CONNECTION, org_number: '165560000000' })
    mockKeepRowsOnCurrentOrgNumber.mockResolvedValue([])
    expect(await hasVerifiedGrant('company-1', 'lasombud')).toBe(false)
    expect(mockKeepRowsOnCurrentOrgNumber).toHaveBeenCalledWith([
      expect.objectContaining({ org_number: '165560000000' }),
    ])
  })
})

describe('hasOmbudReadAccess', () => {
  it('needs mode on, a configured flow and a verified läsombud grant', async () => {
    mockGetConnection.mockResolvedValue(GRANTED_CONNECTION)
    expect(await hasOmbudReadAccess('company-1')).toBe(false) // mode off

    mockMode.mockReturnValue('shadow')
    mockConfigured.mockReturnValue(true)
    expect(await hasOmbudReadAccess('company-1')).toBe(false) // shadow reads stay on BankID

    mockMode.mockReturnValue('on')
    expect(await hasOmbudReadAccess('company-1')).toBe(true)

    mockGetConnection.mockResolvedValue({ ...GRANTED_CONNECTION, lasombud_status: 'denied', status: 'partial' })
    expect(await hasOmbudReadAccess('company-1')).toBe(false)
  })

  it('the OrThrow form throws on a failed connection read instead of answering no grant', async () => {
    mockMode.mockReturnValue('on')
    mockConfigured.mockReturnValue(true)
    mockGetConnectionOrThrow.mockRejectedValue(new Error('skatteverket_company_connections read failed: timeout'))
    await expect(hasOmbudReadAccessOrThrow('company-1')).rejects.toThrow(/read failed/)

    mockGetConnectionOrThrow.mockResolvedValue(GRANTED_CONNECTION)
    expect(await hasOmbudReadAccessOrThrow('company-1')).toBe(true)
  })
})
