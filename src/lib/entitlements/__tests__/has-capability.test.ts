import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  hasCapability,
  hasCapabilityOrThrow,
  requireCapability,
  capabilityBlockedResponse,
  getCompanyIdsWithCapability,
  getCompanyEntitlements,
  getCompanyTrialEnds,
  readCapabilityAxes,
} from '../has-capability'
import { CAPABILITY, CONNECTOR_CAPABILITIES, PAID_CAPABILITIES } from '../keys'
import { createRowsMockSupabase } from '@/tests/helpers'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'

// A grants read failure must reach error tracking (accounted#115): only
// `error` is swapped, every other level stays the real logger.
const { logError } = vi.hoisted(() => ({ logError: vi.fn() }))
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base?: Parameters<typeof actual.createLogger>[1]) => ({
      ...actual.createLogger(module, base),
      error: logError,
    }),
  }
})

/**
 * Per-table mock: each table resolves to its own configured result, so a
 * function that queries several tables in one call (companies → capability_grants
 * → company_capability_config) gets the right answer per table. Any chained
 * method returns the chain; awaiting it (or .maybeSingle()/.or()) resolves to
 * the table's result.
 *
 * The company_capability_grant_rows RPC is the grants read, so it resolves to
 * the capability_grants result unless GRANT_RPC is configured separately
 * (the PGRST202 fallback tests).
 */
type TableResult = { data: unknown; error?: unknown }
const GRANT_RPC = 'rpc:company_capability_grant_rows'
function rpcFor(byTable: Record<string, TableResult>) {
  return (fn: string) => {
    const result = byTable[`rpc:${fn}`] ?? (fn === 'company_capability_grant_rows' ? byTable.capability_grants : undefined) ?? { data: null }
    return Promise.resolve({ data: result.data ?? null, error: result.error ?? null })
  }
}
function makeSupabase(byTable: Record<string, TableResult>): SupabaseClient {
  const chainFor = (table: string) => {
    const result = byTable[table] ?? { data: null, error: null }
    const chain: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) =>
              resolve({ data: result.data ?? null, error: result.error ?? null })
          }
          return () => chain
        },
      },
    )
    return chain
  }
  return { from: (t: string) => chainFor(t), rpc: rpcFor(byTable) } as unknown as SupabaseClient
}

/**
 * Same per-table mock, but every chained call is recorded so a test can
 * assert WHICH filters a query applied (the mock itself ignores them).
 */
type RecordedCall = { table: string; method: string; args: unknown[] }
function makeRecordingSupabase(byTable: Record<string, TableResult>, calls: RecordedCall[]): SupabaseClient {
  const chainFor = (table: string) => {
    const result = byTable[table] ?? { data: null, error: null }
    const chain: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) =>
              resolve({ data: result.data ?? null, error: result.error ?? null })
          }
          return (...args: unknown[]) => {
            calls.push({ table, method: String(prop), args })
            return chain
          }
        },
      },
    )
    return chain
  }
  const rpc = rpcFor(byTable)
  return {
    from: (t: string) => chainFor(t),
    rpc: (fn: string, params: unknown) => {
      calls.push({ table: 'capability_grants', method: 'rpc', args: [fn, params] })
      return rpc(fn)
    },
  } as unknown as SupabaseClient
}
type GrantRpcParams = { p_company_id: string; p_capability_keys: string[]; p_connector_only: boolean }
const grantRpcParams = (calls: RecordedCall[]) =>
  calls
    .filter((c) => c.method === 'rpc' && c.args[0] === 'company_capability_grant_rows')
    .map((c) => c.args[1] as GrantRpcParams)
const sourceFilters = (calls: RecordedCall[]) =>
  calls.filter((c) => c.table === 'capability_grants' && c.method === 'eq' && c.args[0] === 'source')

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('hasCapability', () => {
  it('returns true on self-hosted without touching the DB', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const supabase = makeSupabase({}) // would resolve to null/false if queried
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(true)
  })

  it('development bypasses the gate (all-on) so gated features are testable without a subscription', async () => {
    // This is WHY a lapsed company still sees paid surfaces under `npm run dev`.
    vi.stubEnv('NODE_ENV', 'development')
    const supabase = makeSupabase({}) // no grant: would be false if the gate ran
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(true)
  })

  it('FORCE_PAYWALL=true activates the real gate in development (fail-closed on an expired grant)', async () => {
    vi.stubEnv('NODE_ENV', 'development') // would otherwise bypass
    vi.stubEnv('FORCE_PAYWALL', 'true')
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: iso(-60_000) }] }, // expired
    })
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(false)
  })

  it('FORCE_PAYWALL never overrides self-hosted (stays all-on)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('FORCE_PAYWALL', 'true')
    const supabase = makeSupabase({}) // would resolve null/false if queried
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(true)
  })

  it('returns true for an unexpired company-scoped grant', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: iso(60_000) }] },
      company_capability_config: { data: null },
    })
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(true)
  })

  it('treats a null expiry as never-expiring (true)', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: null }] },
      company_capability_config: { data: null },
    })
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.bank_sync)).toBe(true)
  })

  it('excludeTrial: the seeded trial alone does not entitle, a paid grant beside it does', async () => {
    const company = '11111111-1111-4111-8111-111111111111'
    const trialOnly = makeSupabase({
      capability_grants: { data: [{ capability_key: 'bank_sync', expires_at: iso(60_000), source: 'trial', team_id: null }] },
      company_capability_config: { data: null },
    })
    expect(await hasCapability(trialOnly, company, CAPABILITY.bank_sync)).toBe(true)
    expect(await hasCapability(trialOnly, company, CAPABILITY.bank_sync, { excludeTrial: true })).toBe(false)

    // A card entered during the trial: Stripe keeps the subscription
    // 'trialing' and writes a stripe grant next to the trial row.
    const carded = makeSupabase({
      capability_grants: {
        data: [
          { capability_key: 'bank_sync', expires_at: iso(60_000), source: 'trial', team_id: null },
          { capability_key: 'bank_sync', expires_at: null, source: 'stripe', team_id: null },
        ],
      },
      company_capability_config: { data: null },
    })
    expect(await hasCapability(carded, company, CAPABILITY.bank_sync, { excludeTrial: true })).toBe(true)

    for (const source of ['manual', 'comp']) {
      const agreement = makeSupabase({
        capability_grants: { data: [{ capability_key: 'bank_sync', expires_at: null, source, team_id: null }] },
        company_capability_config: { data: null },
      })
      expect(await hasCapability(agreement, company, CAPABILITY.bank_sync, { excludeTrial: true })).toBe(true)
    }

    const expiredPaid = makeSupabase({
      capability_grants: {
        data: [
          { capability_key: 'bank_sync', expires_at: iso(60_000), source: 'trial', team_id: null },
          { capability_key: 'bank_sync', expires_at: iso(-60_000), source: 'stripe', team_id: null },
        ],
      },
      company_capability_config: { data: null },
    })
    expect(await hasCapability(expiredPaid, company, CAPABILITY.bank_sync, { excludeTrial: true })).toBe(false)
  })

  it('fails closed when there is no grant', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [] },
    })
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(false)
  })

  it('fails closed when the only grant is expired', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: iso(-60_000) }] },
    })
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(false)
  })

  it('honours a firm/team-scoped grant (cascades to the client company)', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: '22222222-2222-4222-8222-222222222222' } },
      capability_grants: { data: [{ expires_at: iso(60_000) }] }, // grant lives on the team
      company_capability_config: { data: null },
    })
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.skatteverket)).toBe(true)
  })

  it('returns false when entitled but explicitly disabled (enablement axis)', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: null }] },
      company_capability_config: { data: { enabled: false } },
    })
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(false)
  })

  it('fails closed when the grants query errors', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: null, error: { message: 'boom' } },
    })
    logError.mockClear()
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(false)
    expect(logError).toHaveBeenCalledWith('capability grants read failed; failing closed', expect.objectContaining({
      companyId: '11111111-1111-4111-8111-111111111111',
      capability: CAPABILITY.ai,
      reason: 'boom',
    }))
  })

  describe('hasCapabilityOrThrow', () => {
    const company = '11111111-1111-4111-8111-111111111111'
    const ask = (byTable: Record<string, TableResult>) => hasCapabilityOrThrow(makeSupabase(byTable), company, CAPABILITY.ai)

    it.each(RESOLVER_FAILURES)('throws "try again" when the grants could not be read: %s', async (_case, error) => {
      await expect(ask({ capability_grants: { data: null, error } })).rejects.toMatchObject({ code: 'TRANSIENT_ERROR' })
    })

    it('names no wait for a fault that stays', async () => {
      await expect(
        ask({ capability_grants: { data: null, error: { code: '42501', message: 'permission denied for table capability_grants' } } }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
    })

    it('answers as the gate does when they were read', async () => {
      const paid = { data: [{ expires_at: null, source: 'stripe' }] }
      expect(await ask({ capability_grants: paid })).toBe(true)
      expect(await ask({ capability_grants: paid, company_capability_config: { data: { enabled: false } } })).toBe(false)
      expect(await ask({ capability_grants: { data: [{ expires_at: iso(-60_000), source: 'stripe' }] } })).toBe(false)
      expect(await ask({ capability_grants: { data: [] } })).toBe(false)
    })
  })

  // A byrå client's user is a member of the company but not of the team, so
  // a direct capability_grants read under RLS never returned the team row
  // and the company was gated despite the team's grant. The RPC resolves it.
  it('entitles a byrå client through the team grant the RPC returns, without a direct grants read', async () => {
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        [GRANT_RPC]: {
          data: [{ capability_key: CAPABILITY.ai, expires_at: null, source: 'manual', team_id: 'team' }],
        },
        // What the old RLS-scoped read saw for such a user.
        capability_grants: { data: [] },
        company_capability_config: { data: null },
      },
      calls,
    )
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(true)
    expect(grantRpcParams(calls)).toEqual([
      {
        p_company_id: '11111111-1111-4111-8111-111111111111',
        p_capability_keys: [CAPABILITY.ai],
        p_connector_only: false,
      },
    ])
    expect(calls.filter((c) => c.table === 'capability_grants' && c.method !== 'rpc')).toHaveLength(0)
  })

  it('falls back to the direct read, team-scoped, when the RPC is missing (PGRST202)', async () => {
    const teamId = '22222222-2222-4222-8222-222222222222'
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        [GRANT_RPC]: { data: null, error: { code: 'PGRST202', message: 'not found' } },
        companies: { data: { team_id: teamId } },
        capability_grants: { data: [{ capability_key: CAPABILITY.ai, expires_at: null }] },
        company_capability_config: { data: null },
      },
      calls,
    )
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(true)
    const scope = calls.find((c) => c.table === 'capability_grants' && c.method === 'or')
    expect(scope?.args[0]).toBe(`company_id.eq.11111111-1111-4111-8111-111111111111,team_id.eq.${teamId}`)
  })

  it('fails closed on any other RPC error (no fallback read)', async () => {
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        [GRANT_RPC]: { data: null, error: { code: '42501', message: 'unauthorized' } },
        capability_grants: { data: [{ capability_key: CAPABILITY.ai, expires_at: null }] },
      },
      calls,
    )
    expect(await hasCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBe(false)
    expect(calls.filter((c) => c.table === 'capability_grants' && c.method !== 'rpc')).toHaveLength(0)
  })
})

describe('getCompanyIdsWithCapability', () => {
  const directCompanyId = '11111111-1111-4111-8111-111111111111'
  const firmCompanyId = '22222222-2222-4222-8222-222222222222'
  const expiredCompanyId = '33333333-3333-4333-8333-333333333333'
  const disabledCompanyId = '44444444-4444-4444-8444-444444444444'
  const teamId = '55555555-5555-4555-8555-555555555555'

  it('resolves direct and firm grants before excluding expired and disabled companies', async () => {
    const supabase = makeSupabase({
      companies: {
        data: [
          { id: directCompanyId, team_id: null },
          { id: firmCompanyId, team_id: teamId },
          { id: expiredCompanyId, team_id: null },
          { id: disabledCompanyId, team_id: null },
        ],
      },
      capability_grants: {
        data: [
          { company_id: directCompanyId, team_id: null, expires_at: null },
          { company_id: null, team_id: teamId, expires_at: iso(60_000) },
          { company_id: expiredCompanyId, team_id: null, expires_at: iso(-60_000) },
          { company_id: disabledCompanyId, team_id: null, expires_at: null },
        ],
      },
      company_capability_config: { data: [{ company_id: disabledCompanyId }] },
    })

    const result = await getCompanyIdsWithCapability(
      supabase,
      [directCompanyId, firmCompanyId, expiredCompanyId, disabledCompanyId],
      CAPABILITY.bank_sync,
    )

    expect([...result].sort()).toEqual([directCompanyId, firmCompanyId].sort())
  })

  it('excludeTrial leaves out companies covered by the seeded trial alone', async () => {
    const supabase = makeSupabase({
      companies: {
        data: [
          { id: directCompanyId, team_id: null },
          { id: firmCompanyId, team_id: teamId },
          { id: expiredCompanyId, team_id: null },
        ],
      },
      capability_grants: {
        data: [
          { company_id: directCompanyId, team_id: null, expires_at: iso(60_000), source: 'trial' },
          { company_id: directCompanyId, team_id: null, expires_at: null, source: 'stripe' },
          { company_id: null, team_id: teamId, expires_at: null, source: 'manual' },
          { company_id: expiredCompanyId, team_id: null, expires_at: iso(60_000), source: 'trial' },
        ],
      },
      company_capability_config: { data: [] },
    })
    const ids = [directCompanyId, firmCompanyId, expiredCompanyId]

    const all = await getCompanyIdsWithCapability(supabase, ids, CAPABILITY.bank_sync)
    expect([...all].sort()).toEqual(ids.slice().sort())
    const paid = await getCompanyIdsWithCapability(supabase, ids, CAPABILITY.bank_sync, { excludeTrial: true })
    expect([...paid].sort()).toEqual([directCompanyId, firmCompanyId].sort())
  })

  it('returns every valid requested company when the paywall is bypassed (self-hosted, local capability)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase({ companies: { data: [{ id: directCompanyId, team_id: null }] } }, calls)

    // A local capability: self-hosted is all-on, so only the live companies
    // are read, never a grant or a config row. The connector capabilities
    // (e.g. skatteverket) are covered in the self-hosted connector block
    // below: they need a grant even here.
    const result = await getCompanyIdsWithCapability(
      supabase,
      [directCompanyId, directCompanyId, 'not-a-uuid'],
      CAPABILITY.ai,
    )

    expect([...result]).toEqual([directCompanyId])
    expect([...new Set(calls.map((c) => c.table))]).toEqual(['companies'])
  })

  it('throws on a database error so a cron run cannot silently skip every payer', async () => {
    const supabase = makeSupabase({
      companies: { data: null, error: { message: 'connection reset' } },
      company_capability_config: { data: [] },
    })

    await expect(
      getCompanyIdsWithCapability(supabase, [directCompanyId], CAPABILITY.bank_sync),
    ).rejects.toThrow('Failed to resolve capability company scopes: connection reset')
  })

  // accounted#198: the bank-sync, Open Payments and skattekonto crons take
  // this list as their work list, so a deleted company still covered by a
  // grant kept being synced. Answered from rows, so the filters decide.
  describe('a deleted company (archived_at set)', () => {
    const liveId = '66666666-6666-4666-8666-666666666666'
    const liveClientId = '77777777-7777-4777-8777-777777777777'
    const deletedOwnGrantId = '88888888-8888-4888-8888-888888888888'
    const deletedTrialId = '99999999-9999-4999-8999-999999999999'
    const deletedClientId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const byraTeamId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const archivedAt = iso(-86_400_000)
    const allIds = [liveId, liveClientId, deletedOwnGrantId, deletedTrialId, deletedClientId]

    function rows(): SupabaseClient {
      return createRowsMockSupabase({
        companies: [
          { id: liveId, team_id: null, archived_at: null },
          { id: liveClientId, team_id: byraTeamId, archived_at: null },
          { id: deletedOwnGrantId, team_id: null, archived_at: archivedAt },
          { id: deletedTrialId, team_id: null, archived_at: archivedAt },
          { id: deletedClientId, team_id: byraTeamId, archived_at: archivedAt },
        ],
        capability_grants: [
          { company_id: liveId, team_id: null, capability_key: 'bank_sync', expires_at: null, source: 'manual' },
          { company_id: deletedOwnGrantId, team_id: null, capability_key: 'bank_sync', expires_at: null, source: 'manual' },
          { company_id: deletedTrialId, team_id: null, capability_key: 'bank_sync', expires_at: iso(86_400_000), source: 'trial' },
          // A byrå agreement never expires and covers every client on the team.
          { company_id: null, team_id: byraTeamId, capability_key: 'bank_sync', expires_at: null, source: 'manual' },
        ],
        company_capability_config: [],
      }).supabase as unknown as SupabaseClient
    }

    it('is entitled to nothing, whether its own grant, the trial or a byrå team grant covers it', async () => {
      const result = await getCompanyIdsWithCapability(rows(), allIds, CAPABILITY.bank_sync)

      expect([...result].sort()).toEqual([liveId, liveClientId].sort())
    })

    it('is entitled to nothing when the paywall is bypassed, too', async () => {
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')

      const result = await getCompanyIdsWithCapability(rows(), allIds, CAPABILITY.ai)

      expect([...result].sort()).toEqual([liveId, liveClientId].sort())
    })
  })
})

describe('requireCapability', () => {
  it('returns null (proceed) when the company has the capability', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: null }] },
      company_capability_config: { data: null },
    })
    expect(await requireCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)).toBeNull()
  })

  it('returns a 403 capability_blocked response when missing', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [] },
    })
    const res = await requireCapability(supabase, '11111111-1111-4111-8111-111111111111', CAPABILITY.ai)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(403)
    const body = await res!.json()
    expect(body.capability_blocked).toBe(true)
    expect(body.capability).toBe(CAPABILITY.ai)
  })
})

describe('readCapabilityAxes', () => {
  const COMPANY = '11111111-1111-4111-8111-111111111111'
  const KEYS = [CAPABILITY.ai, CAPABILITY.bank_sync, CAPABILITY.skatteverket, CAPABILITY.collections]

  it('keeps entitlement and enablement apart: an expired grant is not entitled, a disabled key is reported even when entitled', async () => {
    const supabase = makeSupabase({
      capability_grants: {
        data: [
          { capability_key: 'bank_sync', expires_at: iso(60_000), source: 'stripe', team_id: null },
          { capability_key: 'ai', expires_at: null, source: 'comp', team_id: null },
          { capability_key: 'skatteverket', expires_at: iso(-60_000), source: 'trial', team_id: null },
        ],
      },
      company_capability_config: { data: [{ capability_key: 'ai' }] },
    })
    const axes = await readCapabilityAxes(supabase, COMPANY, KEYS)
    expect([...axes.entitled].sort()).toEqual(['ai', 'bank_sync'])
    expect([...axes.disabled]).toEqual(['ai'])
  })

  it('reads every key in one grant RPC and one config query of those keys, on and off', async () => {
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase({ capability_grants: { data: [] }, company_capability_config: { data: [] } }, calls)
    await readCapabilityAxes(supabase, COMPANY, [...KEYS, CAPABILITY.ai])
    expect(grantRpcParams(calls)).toEqual([
      { p_company_id: COMPANY, p_capability_keys: KEYS, p_connector_only: false },
    ])
    const config = calls.filter((c) => c.table === 'company_capability_config')
    expect(config).toContainEqual({ table: 'company_capability_config', method: 'eq', args: ['company_id', COMPANY] })
    expect(config).toContainEqual({ table: 'company_capability_config', method: 'select', args: ['capability_key, enabled'] })
    expect(config).toContainEqual({ table: 'company_capability_config', method: 'in', args: ['capability_key', KEYS] })
    expect(config.filter((c) => c.method === 'eq' && c.args[0] === 'enabled')).toEqual([])
  })

  it('counts a row as turned off unless it says enabled = true, and reports a config-only key turned on apart', async () => {
    const supabase = makeSupabase({
      capability_grants: { data: [] },
      company_capability_config: {
        data: [
          { capability_key: 'ai', enabled: true },
          { capability_key: 'bank_sync', enabled: false },
          { capability_key: 'package:payroll', enabled: true },
          { capability_key: 'package:bank', enabled: false },
        ],
      },
    })
    const axes = await readCapabilityAxes(supabase, COMPANY, KEYS, { configKeys: ['package:payroll', 'package:bank'] })
    expect([...axes.disabled]).toEqual(['bank_sync'])
    expect([...axes.disabledConfigKeys]).toEqual(['package:bank'])
    expect([...axes.enabledConfigKeys]).toEqual(['package:payroll'])
  })

  it('on a self-host holds local keys outright and asks only for connector grants of connector keys', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase({ capability_grants: { data: [] }, company_capability_config: { data: [] } }, calls)
    const axes = await readCapabilityAxes(supabase, COMPANY, KEYS)
    expect([...axes.entitled]).toEqual(['ai'])
    expect(grantRpcParams(calls)).toEqual([
      { p_company_id: COMPANY, p_capability_keys: ['bank_sync', 'skatteverket', 'collections'], p_connector_only: true },
    ])
  })

  it('throws on a failed grant or config read instead of reporting the key as not entitled', async () => {
    await expect(
      readCapabilityAxes(makeSupabase({ capability_grants: { data: null, error: { message: 'boom' } } }), COMPANY, KEYS),
    ).rejects.toThrow(/capability grants: boom/)
    await expect(
      readCapabilityAxes(
        makeSupabase({ capability_grants: { data: [] }, company_capability_config: { data: null, error: { message: 'down' } } }),
        COMPANY,
        KEYS,
      ),
    ).rejects.toThrow(/capability config: down/)
  })

  it('reads extra config-only keys in the same config query, never as grants, and reports them apart', async () => {
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        capability_grants: { data: [{ capability_key: 'ai', expires_at: null, source: 'stripe', team_id: null }] },
        company_capability_config: { data: [{ capability_key: 'package:payroll' }, { capability_key: 'bank_sync' }] },
      },
      calls,
    )
    const axes = await readCapabilityAxes(supabase, COMPANY, KEYS, { configKeys: ['package:payroll', 'package:bank'] })
    expect(grantRpcParams(calls)).toEqual([{ p_company_id: COMPANY, p_capability_keys: KEYS, p_connector_only: false }])
    expect(calls).toContainEqual({
      table: 'company_capability_config',
      method: 'in',
      args: ['capability_key', [...KEYS, 'package:payroll', 'package:bank']],
    })
    expect([...axes.disabled]).toEqual(['bank_sync'])
    expect([...axes.disabledConfigKeys]).toEqual(['package:payroll'])
  })

  it('refuses a company id that is not a uuid and answers an empty key list without a query', async () => {
    await expect(readCapabilityAxes(makeSupabase({}), 'not-a-uuid', KEYS)).rejects.toThrow(/uuid/)
    const calls: RecordedCall[] = []
    const axes = await readCapabilityAxes(makeRecordingSupabase({}, calls), COMPANY, [])
    expect(axes.entitled.size + axes.disabled.size).toBe(0)
    expect(calls).toEqual([])
  })
})

describe('getCompanyEntitlements', () => {
  const companyId = '11111111-1111-4111-8111-111111111111'

  it('keeps entitlement before enablement and every turned-off config key, for the capabilities resolver', async () => {
    const supabase = makeSupabase({
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: null, source: 'stripe', team_id: null },
          { capability_key: CAPABILITY.bank_sync, expires_at: null, source: 'stripe', team_id: null },
        ],
      },
      company_capability_config: {
        data: [
          { capability_key: 'bank_sync', enabled: false },
          { capability_key: 'package:assets', enabled: false },
        ],
      },
      company_subscriptions: { data: { status: 'active' } },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.capabilities).toEqual([CAPABILITY.ai])
    expect(result.entitledCapabilities).toEqual([CAPABILITY.ai, CAPABILITY.bank_sync])
    expect(result.disabledConfigKeys).toEqual(['bank_sync', 'package:assets'])
    expect(result.enabledConfigKeys).toEqual([])
  })

  it('reads every config row, subtracts only the ones turned off, and reports the ones turned on apart', async () => {
    const supabase = makeSupabase({
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: null, source: 'stripe', team_id: null },
          { capability_key: CAPABILITY.bank_sync, expires_at: null, source: 'stripe', team_id: null },
        ],
      },
      company_capability_config: {
        data: [
          { capability_key: 'ai', enabled: true },
          { capability_key: 'bank_sync', enabled: false },
          { capability_key: 'package:payroll', enabled: true },
        ],
      },
      company_subscriptions: { data: { status: 'active' } },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.capabilities).toEqual([CAPABILITY.ai])
    expect(result.disabledConfigKeys).toEqual(['bank_sync'])
    expect(result.enabledConfigKeys).toEqual(['ai', 'package:payroll'])
  })

  it('reports no turned-off config keys when nothing is entitled, and every paid key under the paywall bypass', async () => {
    const none = await getCompanyEntitlements(
      makeSupabase({ capability_grants: { data: [] }, company_capability_config: { data: [{ capability_key: 'package:payroll', enabled: false }] } }),
      companyId,
    )
    expect(none.entitledCapabilities).toEqual([])
    expect(none.disabledConfigKeys).toEqual(['package:payroll'])

    vi.stubEnv('DISABLE_PAYWALL', 'true')
    const bypassed = await getCompanyEntitlements(makeSupabase({}), companyId)
    expect(bypassed.entitledCapabilities).toEqual([...PAID_CAPABILITIES])
    expect(bypassed.disabledConfigKeys).toEqual([])
  })

  it('reports the trial expiry while the trial is the only source of access', async () => {
    const expiry = iso(10 * 24 * 3600 * 1000)
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: expiry, source: 'trial' },
          { capability_key: CAPABILITY.bank_sync, expires_at: expiry, source: 'trial' },
        ],
      },
      company_capability_config: { data: [] },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.trialEndsAt).toBe(expiry)
    expect(result.capabilities).toContain(CAPABILITY.ai)
    expect(result.capabilities).toContain(CAPABILITY.bank_sync)
    expect(result.entitlementState).toBe('trial')
    expect(result.trialExpiredAt).toBeNull()
  })

  it('reads grants through the RPC only: no companies lookup, no direct capability_grants read', async () => {
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        capability_grants: {
          data: [{ capability_key: CAPABILITY.ai, expires_at: null, source: 'manual', team_id: 'team' }],
        },
        company_capability_config: { data: [] },
        company_subscriptions: { data: null },
      },
      calls,
    )
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.capabilities).toContain(CAPABILITY.ai)
    expect(result.coverage).toEqual({ kind: 'team', coveredUntil: null })
    expect(grantRpcParams(calls)).toEqual([
      { p_company_id: companyId, p_capability_keys: PAID_CAPABILITIES, p_connector_only: false },
    ])
    expect(calls.map((c) => c.table)).not.toContain('companies')
    expect(calls.filter((c) => c.table === 'capability_grants' && c.method !== 'rpc')).toHaveLength(0)
  })

  it('falls back to the direct read when the RPC is missing (PGRST202), skipping the lookup when teamId is supplied', async () => {
    const teamId = '22222222-2222-4222-8222-222222222222'
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        [GRANT_RPC]: { data: null, error: { code: 'PGRST202', message: 'not found' } },
        // Deliberately wrong: if the lookup ran, the team scope would be lost.
        companies: { data: { team_id: null } },
        capability_grants: {
          data: [{ capability_key: CAPABILITY.ai, expires_at: null, source: 'stripe' }],
        },
        company_capability_config: { data: [] },
      },
      calls,
    )
    const result = await getCompanyEntitlements(supabase, companyId, { teamId })
    expect(result.capabilities).toContain(CAPABILITY.ai)
    expect(result.entitlementState).toBe('paid')
    expect(calls.map((c) => c.table)).not.toContain('companies')
    const scope = calls.find((c) => c.table === 'capability_grants' && c.method === 'or')
    expect(scope?.args[0]).toBe(`company_id.eq.${companyId},team_id.eq.${teamId}`)
  })

  it('hides the trial once a non-trial grant is active (converted customer)', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: iso(10 * 24 * 3600 * 1000), source: 'trial' },
          { capability_key: CAPABILITY.ai, expires_at: null, source: 'stripe' },
        ],
      },
      company_capability_config: { data: [] },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.trialEndsAt).toBeNull()
    expect(result.capabilities).toContain(CAPABILITY.ai)
    expect(result.entitlementState).toBe('paid')
    expect(result.trialExpiredAt).toBeNull()
  })

  it('reports trial_expired with the lapsed expiry after the trial lapsed', async () => {
    const expiredEarlier = iso(-120_000)
    const expiredLatest = iso(-60_000)
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: expiredLatest, source: 'trial' },
          { capability_key: CAPABILITY.bank_sync, expires_at: expiredEarlier, source: 'trial' },
        ],
      },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.trialEndsAt).toBeNull()
    expect(result.capabilities).toEqual([])
    expect(result.entitlementState).toBe('trial_expired')
    // Latest expiry across the trial rows, even though all are expired.
    expect(result.trialExpiredAt).toBe(expiredLatest)
  })

  it('reports lapsed_subscription for a churned payer (cancelled subscription, expired trial rows)', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [{ capability_key: CAPABILITY.ai, expires_at: iso(-60_000), source: 'trial' }],
      },
      company_subscriptions: { data: { status: 'canceled' } },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.entitlementState).toBe('lapsed_subscription')
    expect(result.trialEndsAt).toBeNull()
    expect(result.capabilities).toEqual([])
  })

  it('a live subscription status never marks a company lapsed', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [{ capability_key: CAPABILITY.ai, expires_at: iso(-60_000), source: 'trial' }],
      },
      company_subscriptions: { data: { status: 'active' } },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.entitlementState).toBe('trial_expired')
  })

  it('a lone comp multi_user grant is a seat, not the paid product', async () => {
    const trialExpiry = iso(-60_000)
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: trialExpiry, source: 'trial', team_id: null },
          { capability_key: CAPABILITY.multi_user, expires_at: null, source: 'comp', team_id: null },
        ],
      },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.entitlementState).toBe('trial_expired')
    expect(result.coverage).toBeNull()
    // The seat itself is still entitled.
    expect(result.capabilities).toContain(CAPABILITY.multi_user)
  })

  it('covers an invoice customer by agreement with the grant expiry', async () => {
    const until = iso(200 * 24 * 3600 * 1000)
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: iso(-60_000), source: 'trial', team_id: null },
          { capability_key: CAPABILITY.ai, expires_at: until, source: 'manual', team_id: null },
        ],
      },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.entitlementState).toBe('paid')
    expect(result.coverage).toEqual({ kind: 'agreement', coveredUntil: until })
  })

  it('agreement coveredUntil is the earliest dated expiry, ignoring open-ended and multi_user rows', async () => {
    const sooner = iso(30 * 24 * 3600 * 1000)
    const later = iso(300 * 24 * 3600 * 1000)
    const soonest = iso(5 * 24 * 3600 * 1000)
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: later, source: 'comp', team_id: null },
          { capability_key: CAPABILITY.bank_sync, expires_at: sooner, source: 'comp', team_id: null },
          { capability_key: CAPABILITY.skatteverket, expires_at: null, source: 'comp', team_id: null },
          { capability_key: CAPABILITY.multi_user, expires_at: soonest, source: 'comp', team_id: null },
        ],
      },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.coverage).toEqual({ kind: 'agreement', coveredUntil: sooner })
  })

  it('an all open-ended agreement has no end date', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [{ capability_key: CAPABILITY.ai, expires_at: null, source: 'comp', team_id: null }],
      },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.coverage).toEqual({ kind: 'agreement', coveredUntil: null })
  })

  it('an expired manual grant covers nothing', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [{ capability_key: CAPABILITY.ai, expires_at: iso(-60_000), source: 'manual', team_id: null }],
      },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.coverage).toBeNull()
    expect(result.entitlementState).not.toBe('paid')
  })

  it('a stripe grant wins over a manual grant', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: iso(10 * 24 * 3600 * 1000), source: 'manual', team_id: null },
          { capability_key: CAPABILITY.ai, expires_at: iso(20 * 24 * 3600 * 1000), source: 'stripe', team_id: null },
        ],
      },
      company_subscriptions: { data: { status: 'active' } },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.coverage).toEqual({ kind: 'subscription', coveredUntil: null })
  })

  it('a trialing subscription is subscription coverage before any stripe grant lands', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: {
        data: [{ capability_key: CAPABILITY.ai, expires_at: iso(10 * 24 * 3600 * 1000), source: 'trial', team_id: null }],
      },
      company_subscriptions: { data: { status: 'trialing' } },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.coverage).toEqual({ kind: 'subscription', coveredUntil: null })
    expect(result.entitlementState).toBe('trial')
  })

  it('a team-scoped grant is team coverage and wins over a company agreement', async () => {
    const teamId = '22222222-2222-4222-8222-222222222222'
    const supabase = makeSupabase({
      companies: { data: { team_id: teamId } },
      capability_grants: {
        data: [
          { capability_key: CAPABILITY.ai, expires_at: null, source: 'manual', team_id: teamId },
          { capability_key: CAPABILITY.ai, expires_at: iso(10 * 24 * 3600 * 1000), source: 'comp', team_id: null },
        ],
      },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.entitlementState).toBe('paid')
    expect(result.coverage).toEqual({ kind: 'team', coveredUntil: null })
  })

  it('reports none when no grant rows exist at all', async () => {
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [] },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.entitlementState).toBe('none')
    expect(result.trialEndsAt).toBeNull()
    expect(result.trialExpiredAt).toBeNull()
    expect(result.capabilities).toEqual([])
  })

  it('self-hosted holds every local paid capability with no trial countdown; connector keys need a grant', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [] },
      company_capability_config: { data: [] },
    })
    const result = await getCompanyEntitlements(supabase, companyId)
    expect(result.trialEndsAt).toBeNull()
    expect(result.capabilities).toEqual(PAID_CAPABILITIES.filter((k) => !CONNECTOR_CAPABILITIES.includes(k)))
    // No trial exists on a self-host: 'none' until a connector grant is active.
    expect(result.entitlementState).toBe('none')
  })

  it('dev bypass on a self-host still holds everything (connector keys included)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('NODE_ENV', 'development')
    const result = await getCompanyEntitlements(makeSupabase({}), companyId)
    expect(result.capabilities).toEqual([...PAID_CAPABILITIES])
    expect(result.entitlementState).toBe('paid')
  })
})

describe('getCompanyTrialEnds', () => {
  const onTrial = '11111111-1111-4111-8111-111111111111'
  const paying = '22222222-2222-4222-8222-222222222222'
  const byraCovered = '33333333-3333-4333-8333-333333333333'
  const ended = '44444444-4444-4444-8444-444444444444'
  const teamTrial = '55555555-5555-4555-8555-555555555555'
  const byraTeam = '66666666-6666-4666-8666-666666666666'
  const ownTeam = '77777777-7777-4777-8777-777777777777'
  const soon = iso(3 * 24 * 3600 * 1000)
  const later = iso(10 * 24 * 3600 * 1000)

  function rows() {
    return createRowsMockSupabase({
      capability_grants: [
        { id: 'g1', company_id: onTrial, team_id: null, capability_key: 'ai', expires_at: soon, source: 'trial' },
        { id: 'g2', company_id: onTrial, team_id: null, capability_key: 'bank_sync', expires_at: later, source: 'trial' },
        { id: 'g3', company_id: paying, team_id: null, capability_key: 'ai', expires_at: later, source: 'trial' },
        { id: 'g4', company_id: paying, team_id: null, capability_key: 'ai', expires_at: null, source: 'stripe' },
        { id: 'g5', company_id: byraCovered, team_id: null, capability_key: 'ai', expires_at: later, source: 'trial' },
        { id: 'g6', company_id: null, team_id: byraTeam, capability_key: 'ai', expires_at: null, source: 'manual' },
        { id: 'g7', company_id: ended, team_id: null, capability_key: 'ai', expires_at: iso(-60_000), source: 'trial' },
        // A trial row on the company's team counts for the company, as company_capability_grant_rows reads it.
        { id: 'g8', company_id: null, team_id: ownTeam, capability_key: 'ai', expires_at: soon, source: 'trial' },
        // Not a paid key: never read.
        { id: 'g9', company_id: ended, team_id: null, capability_key: 'not_a_paid_key', expires_at: later, source: 'trial' },
      ],
    })
  }
  const companies = [
    { companyId: onTrial, teamId: null },
    { companyId: paying, teamId: null },
    { companyId: byraCovered, teamId: byraTeam },
    { companyId: ended, teamId: null },
    { companyId: teamTrial, teamId: ownTeam },
    { companyId: 'not-a-uuid', teamId: null },
  ]

  it("answers each company's trial end as getCompanyEntitlements does, in one company read and one team read", async () => {
    const mock = rows()
    const ends = await getCompanyTrialEnds(mock.supabase as unknown as SupabaseClient, companies)

    expect(ends).toEqual(new Map([[onTrial, later], [teamTrial, soon]]))
    expect(mock.tables()).toEqual(['capability_grants', 'capability_grants'])
    const scopes = mock.findCalls('capability_grants', 'in').filter(([column]) => column !== 'capability_key')
    expect(scopes).toEqual([
      ['company_id', [onTrial, paying, byraCovered, ended, teamTrial]],
      ['team_id', [byraTeam, ownTeam]],
    ])
  })

  it('agrees with getCompanyEntitlements for a company on its trial alone', async () => {
    const expiry = iso(5 * 24 * 3600 * 1000)
    const grants = [
      { capability_key: CAPABILITY.ai, expires_at: expiry, source: 'trial', team_id: null },
      { capability_key: CAPABILITY.multi_user, expires_at: null, source: 'manual', team_id: null },
    ]
    const single = await getCompanyEntitlements(makeSupabase({ capability_grants: { data: grants } }), onTrial)
    const bulk = await getCompanyTrialEnds(
      createRowsMockSupabase({ capability_grants: grants.map((g, i) => ({ id: `g${i}`, company_id: onTrial, ...g })) }).supabase as unknown as SupabaseClient,
      [{ companyId: onTrial, teamId: null }],
    )
    expect(single.trialEndsAt).toBe(expiry)
    expect(bulk.get(onTrial)).toBe(single.trialEndsAt)
  })

  it('reads nothing and answers no trial on a self-host or under the paywall bypass', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const selfHosted = rows()
    expect(await getCompanyTrialEnds(selfHosted.supabase as unknown as SupabaseClient, companies)).toEqual(new Map())
    expect(selfHosted.tables()).toEqual([])

    vi.unstubAllEnvs()
    vi.stubEnv('DISABLE_PAYWALL', 'true')
    const bypassed = rows()
    expect(await getCompanyTrialEnds(bypassed.supabase as unknown as SupabaseClient, companies)).toEqual(new Map())
    expect(bypassed.tables()).toEqual([])
  })

  it('throws on a failed read', async () => {
    const supabase = makeSupabase({ capability_grants: { data: null, error: { message: 'connection reset' } } })
    await expect(getCompanyTrialEnds(supabase, [{ companyId: onTrial, teamId: null }])).rejects.toThrow('connection reset')
  })
})

describe('capabilityBlockedResponse', () => {
  it('returns a bilingual 403 carrying the capability key', async () => {
    const res = capabilityBlockedResponse(CAPABILITY.bank_sync)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toBeTruthy()
    expect(body.error_en).toBeTruthy()
    expect(body.capability_blocked).toBe(true)
    expect(body.capability).toBe(CAPABILITY.bank_sync)
  })
})

/**
 * Sovereign self-host partition (plan WS3 PR3). Local capabilities stay all-on
 * on a self-host; the CONNECTOR_CAPABILITIES (bank sync, Skatteverket, org
 * lookup, migration: services Accounted operates) fall through to the grant
 * lookup, where the connector sync writes source='connector' rows. Hosted
 * behaviour is untouched by construction (the tests above still pass).
 */
describe('self-hosted connector capabilities', () => {
  const COMPANY = '11111111-1111-4111-8111-111111111111'

  it('keeps every local capability all-on without touching the DB', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const supabase = makeSupabase({})
    for (const key of PAID_CAPABILITIES.filter((k) => !CONNECTOR_CAPABILITIES.includes(k))) {
      expect(await hasCapability(supabase, COMPANY, key), key).toBe(true)
    }
  })

  it('gates a connector capability on a grant (true with an active connector grant)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: iso(60_000) }] },
      company_capability_config: { data: null },
    })
    expect(await hasCapability(supabase, COMPANY, CAPABILITY.bank_sync)).toBe(true)
  })

  it('fails closed for a connector capability without a grant, and once the grant expired (offline grace over)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    expect(
      await hasCapability(
        makeSupabase({ companies: { data: { team_id: null } }, capability_grants: { data: [] } }),
        COMPANY,
        CAPABILITY.skatteverket,
      ),
    ).toBe(false)
    expect(
      await hasCapability(
        makeSupabase({
          companies: { data: { team_id: null } },
          capability_grants: { data: [{ expires_at: iso(-60_000) }] },
        }),
        COMPANY,
        CAPABILITY.org_lookup,
      ),
    ).toBe(false)
  })

  it('keeps the dev bypass all-on on a self-host, connector capabilities included', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('NODE_ENV', 'development')
    expect(await hasCapability(makeSupabase({}), COMPANY, CAPABILITY.migration)).toBe(true)
  })

  it('lets FORCE_PAYWALL run the real gate for connector capabilities but never for local ones', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('FORCE_PAYWALL', 'true')
    const noGrant = makeSupabase({ companies: { data: { team_id: null } }, capability_grants: { data: [] } })
    expect(await hasCapability(noGrant, COMPANY, CAPABILITY.bank_sync)).toBe(false)
    expect(await hasCapability(noGrant, COMPANY, CAPABILITY.ai)).toBe(true)
  })

  it('bulk resolution honours the same partition', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const supabase = makeSupabase({
      companies: { data: [{ id: COMPANY, team_id: null }] },
      company_capability_config: { data: [] },
      capability_grants: { data: [] },
    })
    expect(await getCompanyIdsWithCapability(supabase, [COMPANY], CAPABILITY.ai)).toEqual(new Set([COMPANY]))
    expect(await getCompanyIdsWithCapability(supabase, [COMPANY], CAPABILITY.bank_sync)).toEqual(new Set())
  })

  it('getCompanyEntitlements reports local paid keys plus active connector keys, state paid/none, no trial copy', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const localPaid = PAID_CAPABILITIES.filter((k) => !CONNECTOR_CAPABILITIES.includes(k))

    const without = await getCompanyEntitlements(
      makeSupabase({ companies: { data: { team_id: null } }, capability_grants: { data: [] }, company_capability_config: { data: [] } }),
      COMPANY,
    )
    expect(without.capabilities).toEqual(localPaid)
    expect(without.entitlementState).toBe('none')
    expect(without.trialEndsAt).toBeNull()
    expect(without.trialExpiredAt).toBeNull()

    const withGrant = await getCompanyEntitlements(
      makeSupabase({
        companies: { data: { team_id: null } },
        capability_grants: { data: [{ capability_key: 'bank_sync', expires_at: iso(60_000), source: 'connector' }] },
        company_capability_config: { data: [] },
      }),
      COMPANY,
    )
    expect(withGrant.capabilities).toEqual(PAID_CAPABILITIES.filter((k) => localPaid.includes(k) || k === CAPABILITY.bank_sync))
    expect(withGrant.entitlementState).toBe('paid')
  })

  // The dashboard layout passes teamId, which moves the grants read into the
  // early wave (#1946). That call site and the fallback read must narrow to
  // the same key list and carry the same source filter, or the self-host
  // partition silently reads every paid key on the layout path. The in-loop
  // source check masks a lost narrowing, so this pins the query itself.
  it('getCompanyEntitlements with teamId narrows the early grants read to connector keys and source=connector on a self-host', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        // Deliberately wrong: the lookup must not run when teamId is supplied.
        companies: { data: { team_id: null } },
        capability_grants: { data: [] },
        company_capability_config: { data: [] },
        company_subscriptions: { data: null },
      },
      calls,
    )
    const result = await getCompanyEntitlements(supabase, COMPANY, { teamId: null })
    expect(grantRpcParams(calls)).toEqual([
      {
        p_company_id: COMPANY,
        p_capability_keys: PAID_CAPABILITIES.filter((k) => CONNECTOR_CAPABILITIES.includes(k)),
        p_connector_only: true,
      },
    ])
    expect(calls.map((c) => c.table)).not.toContain('companies')
    expect(result.capabilities).toEqual(PAID_CAPABILITIES.filter((k) => !CONNECTOR_CAPABILITIES.includes(k)))
    expect(result.entitlementState).toBe('none')
  })

  it('getCompanyEntitlements with teamId reads every paid key and every source on hosted', async () => {
    const TEAM = '55555555-5555-4555-8555-555555555555'
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        companies: { data: { team_id: null } },
        capability_grants: { data: [] },
        company_capability_config: { data: [] },
        company_subscriptions: { data: null },
      },
      calls,
    )
    await getCompanyEntitlements(supabase, COMPANY, { teamId: TEAM })
    expect(grantRpcParams(calls)).toEqual([
      { p_company_id: COMPANY, p_capability_keys: PAID_CAPABILITIES, p_connector_only: false },
    ])
    expect(calls.map((c) => c.table)).not.toContain('companies')
  })

  // The trial-seed trigger writes source='trial' rows for bank_sync and
  // skatteverket on every company insert, self-hosts included. Only the
  // connector sync's own rows may unlock a connector capability there.
  it('reads only source=connector grants on a self-host, so the trial seed cannot unlock a connector', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        companies: { data: { team_id: null } },
        capability_grants: { data: [{ expires_at: iso(60_000) }] },
        company_capability_config: { data: null },
      },
      calls,
    )
    expect(await hasCapability(supabase, COMPANY, CAPABILITY.bank_sync)).toBe(true)
    expect(grantRpcParams(calls).map((p) => p.p_connector_only)).toEqual([true])
  })

  it('bulk resolution applies the source=connector filter to both the company and the firm grant reads', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const TEAM = '55555555-5555-4555-8555-555555555555'
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        companies: { data: [{ id: COMPANY, team_id: TEAM }] },
        company_capability_config: { data: [] },
        capability_grants: { data: [] },
      },
      calls,
    )
    await getCompanyIdsWithCapability(supabase, [COMPANY], CAPABILITY.skatteverket)
    expect(sourceFilters(calls).map((c) => c.args)).toEqual([
      ['source', 'connector'],
      ['source', 'connector'],
    ])
  })

  it('hosted keeps reading grants of every source (trial, stripe, comp, manual): no connector filter', async () => {
    const calls: RecordedCall[] = []
    const supabase = makeRecordingSupabase(
      {
        companies: { data: { team_id: null } },
        capability_grants: { data: [{ expires_at: iso(60_000) }] },
        company_capability_config: { data: null },
      },
      calls,
    )
    expect(await hasCapability(supabase, COMPANY, CAPABILITY.bank_sync)).toBe(true)
    expect(grantRpcParams(calls).map((p) => p.p_connector_only)).toEqual([false])

    const bulkCalls: RecordedCall[] = []
    await getCompanyIdsWithCapability(
      makeRecordingSupabase(
        {
          companies: { data: [{ id: COMPANY, team_id: null }] },
          company_capability_config: { data: [] },
          capability_grants: { data: [] },
        },
        bulkCalls,
      ),
      [COMPANY],
      CAPABILITY.bank_sync,
    )
    expect(sourceFilters(bulkCalls)).toHaveLength(0)
  })

  it('getCompanyEntitlements ignores trial-seeded connector rows on a self-host', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const localPaid = PAID_CAPABILITIES.filter((k) => !CONNECTOR_CAPABILITIES.includes(k))

    const seededOnly = await getCompanyEntitlements(
      makeSupabase({
        companies: { data: { team_id: null } },
        capability_grants: {
          data: [
            { capability_key: 'bank_sync', expires_at: iso(60_000), source: 'trial' },
            { capability_key: 'skatteverket', expires_at: iso(60_000), source: 'trial' },
          ],
        },
        company_capability_config: { data: [] },
      }),
      COMPANY,
    )
    expect(seededOnly.capabilities).toEqual(localPaid)
    expect(seededOnly.entitlementState).toBe('none')
    expect(seededOnly.trialEndsAt).toBeNull()
    expect(seededOnly.trialExpiredAt).toBeNull()

    const mixed = await getCompanyEntitlements(
      makeSupabase({
        companies: { data: { team_id: null } },
        capability_grants: {
          data: [
            { capability_key: 'bank_sync', expires_at: iso(60_000), source: 'trial' },
            { capability_key: 'skatteverket', expires_at: iso(60_000), source: 'connector' },
          ],
        },
        company_capability_config: { data: [] },
      }),
      COMPANY,
    )
    expect(mixed.capabilities).toEqual(
      PAID_CAPABILITIES.filter((k) => localPaid.includes(k) || k === CAPABILITY.skatteverket),
    )
    expect(mixed.entitlementState).toBe('paid')
  })
})

/**
 * Own-credentials seam: a self-host that serves an upstream from its OWN
 * credentials (its own Enable Banking registration, its own Skatteverket
 * client) is never connector-gated for it. Without this, upgrading an
 * own-credentials self-host would silently kill working bank/SKV integrations
 * (the 2026-08-17 folded-flag incident, recreated). Hosted never reaches the
 * seam: isBypassedFor checks isSelfHosted() first.
 */
describe('self-hosted own-credentials seam', () => {
  const COMPANY = '11111111-1111-4111-8111-111111111111'
  const CRED_VARS = [
    'ENABLE_BANKING_APP_ID',
    'ENABLE_BANKING_APP_ID_PRODUCTION',
    'ENABLE_BANKING_PRIVATE_KEY',
    'ENABLE_BANKING_PRIVATE_KEY_PRODUCTION',
    'SKATTEVERKET_OAUTH2_CLIENT_ID',
    'SKATTEVERKET_APIGW_CLIENT_ID',
  ] as const
  const stubNoOwnCredentials = () => {
    for (const v of CRED_VARS) vi.stubEnv(v, '')
  }

  it('own EB credentials keep bank_sync all-on without touching the DB (FORCE_PAYWALL included)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('FORCE_PAYWALL', 'true')
    stubNoOwnCredentials()
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'own-app-id')
    const supabase = makeSupabase({}) // would resolve null/false if queried
    expect(await hasCapability(supabase, COMPANY, CAPABILITY.bank_sync)).toBe(true)
    // skatteverket has no own credentials here: still gated.
    expect(
      await hasCapability(
        makeSupabase({ companies: { data: { team_id: null } }, capability_grants: { data: [] } }),
        COMPANY,
        CAPABILITY.skatteverket,
      ),
    ).toBe(false)
  })

  it('own SKV credentials keep skatteverket all-on (either client id variant)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    stubNoOwnCredentials()
    vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', 'own-client')
    expect(await hasCapability(makeSupabase({}), COMPANY, CAPABILITY.skatteverket)).toBe(true)
    vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', '')
    vi.stubEnv('SKATTEVERKET_OAUTH2_CLIENT_ID', 'own-oauth-client')
    expect(await hasCapability(makeSupabase({}), COMPANY, CAPABILITY.skatteverket)).toBe(true)
  })

  it('own credentials never unlock org_lookup or migration (no own-credentials form exists)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    stubNoOwnCredentials()
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'own-app-id')
    vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', 'own-client')
    const noGrant = makeSupabase({ companies: { data: { team_id: null } }, capability_grants: { data: [] } })
    expect(await hasCapability(noGrant, COMPANY, CAPABILITY.org_lookup)).toBe(false)
    expect(await hasCapability(noGrant, COMPANY, CAPABILITY.migration)).toBe(false)
  })

  it('hosted behaviour is unchanged by credential env vars (gate still runs)', async () => {
    stubNoOwnCredentials()
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'hosted-always-has-these')
    const supabase = makeSupabase({
      companies: { data: { team_id: null } },
      capability_grants: { data: [{ expires_at: iso(-60_000) }] }, // expired
    })
    expect(await hasCapability(supabase, COMPANY, CAPABILITY.bank_sync)).toBe(false)
  })

  it('bulk resolution honours the seam', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    stubNoOwnCredentials()
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'own-app-id')
    const supabase = makeSupabase({
      companies: { data: [{ id: COMPANY, team_id: null }] },
      company_capability_config: { data: [] },
      capability_grants: { data: [] },
    })
    expect(await getCompanyIdsWithCapability(supabase, [COMPANY], CAPABILITY.bank_sync)).toEqual(new Set([COMPANY]))
    expect(await getCompanyIdsWithCapability(supabase, [COMPANY], CAPABILITY.skatteverket)).toEqual(new Set())
  })

  it('getCompanyEntitlements counts own-credential keys as local paid and narrows the grants read', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    stubNoOwnCredentials()
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'own-app-id')
    const calls: RecordedCall[] = []
    const result = await getCompanyEntitlements(
      makeRecordingSupabase(
        {
          companies: { data: { team_id: null } },
          capability_grants: { data: [] },
          company_capability_config: { data: [] },
          company_subscriptions: { data: null },
        },
        calls,
      ),
      COMPANY,
    )
    expect(result.capabilities).toContain(CAPABILITY.bank_sync)
    expect(result.capabilities).not.toContain(CAPABILITY.skatteverket)
    expect(result.entitlementState).toBe('none') // no connector grant; touchpoint renders nothing
    // collections has no own-credentials form: it always needs a connector grant.
    expect(grantRpcParams(calls).map((p) => p.p_capability_keys)).toEqual([[CAPABILITY.skatteverket, CAPABILITY.collections]])
  })

  it('getCompanyEntitlements reads grants only for collections when every other connector upstream has own credentials', async () => {
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    stubNoOwnCredentials()
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'own-app-id')
    vi.stubEnv('SKATTEVERKET_APIGW_CLIENT_ID', 'own-client')
    const calls: RecordedCall[] = []
    const result = await getCompanyEntitlements(
      makeRecordingSupabase(
        {
          companies: { data: { team_id: null } },
          company_capability_config: { data: [] },
          company_subscriptions: { data: null },
        },
        calls,
      ),
      COMPANY,
      { teamId: null },
    )
    // Collections runs only behind Connect, so even an instance with every
    // own credential needs the connector grant for it.
    expect(result.capabilities).toEqual(PAID_CAPABILITIES.filter((k) => k !== CAPABILITY.collections))
    expect(grantRpcParams(calls).map((p) => p.p_capability_keys)).toEqual([[CAPABILITY.collections]])
  })

  it('self-host block copy names the connector key, hosted copy keeps the subscription upsell', async () => {
    stubNoOwnCredentials()
    const hosted = await capabilityBlockedResponse(CAPABILITY.bank_sync).json()
    expect(hosted.error).toContain('prenumeration')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    const selfHost = await capabilityBlockedResponse(CAPABILITY.bank_sync).json()
    expect(selfHost.error).toContain('GNUBOK_CONNECTOR_KEY')
    expect(selfHost.error_en).toContain('GNUBOK_CONNECTOR_KEY')
  })
})
