import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

const cookieMocks = vi.hoisted(() => ({ set: vi.fn() }))

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ set: cookieMocks.set })),
  headers: vi.fn(async () => new Headers()),
}))

const deadlineMocks = vi.hoisted(() => ({
  regenerate: vi.fn().mockResolvedValue({ created: 1, deleted: 0 }),
}))

vi.mock('@/lib/tax/deadline-generator', () => ({
  regenerateTaxDeadlinesForUser: deadlineMocks.regenerate,
  toDeadlineSettings: vi.fn((settings: Record<string, unknown>) => settings),
}))

// The rest of the module stays real; only the active-company write is mocked.
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  setActiveCompany: vi.fn().mockResolvedValue(undefined),
}))

// SCB is off by default (no credentials in tests); the säte tests switch it on.
const scbMocks = vi.hoisted(() => ({ configured: false, lookupByOrgNumber: vi.fn() }))

vi.mock('@/lib/parties/scb/config', () => ({
  isScbConfigured: () => scbMocks.configured,
  scbConfigFromEnv: () => ({ baseUrl: 'https://scb.test', pfx: Buffer.from(''), passphrase: 'x', timeoutMs: 20_000 }),
}))

vi.mock('@/lib/parties/scb/client', () => ({
  createScbClient: () => ({ lookupByOrgNumber: scbMocks.lookupByOrgNumber }),
}))

// The company register, as core asks it; knows nothing unless a test says so.
const registryMocks = vi.hoisted(() => ({ lookup: vi.fn() }))

vi.mock('@/lib/company-lookup/registry-lookup', () => ({
  lookupCompanyInRegistry: (...a: unknown[]) => registryMocks.lookup(...a),
}))

// The byrå behind the done screen's client question; asks nothing by default.
const byraMocks = vi.hoisted(() => ({ byraForNewCompany: vi.fn() }))

vi.mock('@/lib/company/byra-client-question', () => ({
  byraForNewCompany: (...a: unknown[]) => byraMocks.byraForNewCompany(...a),
}))

// Brand-host signup homing: no brand host unless a test names one.
const brandMocks = vi.hoisted(() => ({ resolveBrandByHost: vi.fn(), isEmailOnBrandAllowlist: vi.fn() }))

vi.mock('@/lib/branding/resolve', () => ({
  resolveBrandByHost: (...a: unknown[]) => brandMocks.resolveBrandByHost(...a),
}))

vi.mock('@/lib/auth/brand-signup-gate', () => ({
  isEmailOnBrandAllowlist: (...a: unknown[]) => brandMocks.isEmailOnBrandAllowlist(...a),
}))

import { credentialUnread } from '@/lib/auth/credential-unread'
import { createClient, createServiceClient } from '@/lib/supabase/server'
import { headers } from 'next/headers'
import { setActiveCompany } from '@/lib/company/context'
import { createCompanyFromOnboarding } from '../actions'

const mockCreateClient = vi.mocked(createClient)
const mockSetActiveCompany = vi.mocked(setActiveCompany)

type CapturedCall = { table: string; method: string; args: unknown[] }

/**
 * Builds a chainable Supabase mock that records every method call, allows
 * per-table result seeding, and returns a capture log the test can assert on.
 *
 * - `results[table][method]` (optional) is returned when the chain ends on
 *   that method, and `results[table].then` when the chain itself is awaited.
 *   Chains otherwise resolve to `{ data: null, error: null }`.
 * - Unknown methods on the chain no-op and return the chain so callers can
 *   keep chaining freely.
 */
function buildSupabase(opts: {
  user: { id: string } | null
  results?: Record<string, Record<string, { data?: unknown; error?: unknown }>>
  rpcResults?: Record<string, { data?: unknown; error?: unknown }>
}) {
  const calls: CapturedCall[] = []
  const { user, results = {}, rpcResults = {} } = opts

  function makeChain(table: string) {
    const record = (method: string, args: unknown[]) => {
      calls.push({ table, method, args })
    }
    const chain: Record<string, unknown> = {}
    const methods = ['select', 'eq', 'is', 'in', 'order', 'limit', 'range', 'maybeSingle', 'single', 'insert', 'upsert', 'delete', 'update']
    for (const m of methods) {
      chain[m] = (...args: unknown[]) => {
        record(m, args)
        const canTerminate = results[table]?.[m]
        if (canTerminate) {
          return Promise.resolve({
            data: canTerminate.data ?? null,
            error: canTerminate.error ?? null,
          })
        }
        return chain
      }
    }
    chain.then = (resolve: (v: unknown) => void) => {
      const awaited = results[table]?.then
      resolve({ data: awaited?.data ?? null, error: awaited?.error ?? null })
    }
    return chain
  }

  const supabase = {
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user } }),
    },
    from: vi.fn().mockImplementation((table: string) => makeChain(table)),
    rpc: vi.fn().mockImplementation((name: string) => {
      const result = rpcResults[name]
      if (result) {
        return Promise.resolve({ data: result.data ?? null, error: result.error ?? null })
      }
      return Promise.resolve({ data: null, error: null })
    }),
  }

  return { supabase, calls }
}

beforeEach(() => {
  vi.clearAllMocks()
  deadlineMocks.regenerate.mockResolvedValue({ created: 1, deleted: 0 })
  scbMocks.configured = false
  registryMocks.lookup.mockResolvedValue({ status: 'not_found' })
  byraMocks.byraForNewCompany.mockResolvedValue(null)
  brandMocks.resolveBrandByHost.mockResolvedValue(null)
  brandMocks.isEmailOnBrandAllowlist.mockResolvedValue(false)
})

describe('createCompanyFromOnboarding: org_number validation', () => {
  it('rejects malformed org_numbers at the guard boundary', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: { create_company_with_owner: { data: 'x' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'team-1',
      settings: {
        entity_type: 'aktiebolag',
        company_name: 'Broken AB',
        org_number: 'abc123', // not a 10- or 12-digit number
      },
      fiscalPeriod: {
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        name: 'Räkenskapsår 2026',
      },
    })

    expect(result.error).toBe('org_number_invalid')
    // Must NOT have reached the create RPC: otherwise we'd save a malformed
    // org_number and poison SIE/SRU exports.
    const rpcCreate = supabase.rpc.mock.calls.find(([name]) => name === 'create_company_with_owner')
    expect(rpcCreate).toBeUndefined()
  })

  it('rejects right-length org_numbers with invalid Luhn check digit', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: { create_company_with_owner: { data: 'x' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'team-1',
      settings: {
        entity_type: 'aktiebolag',
        company_name: 'Fake AB',
        // 10 digits but Luhn check digit is wrong (real Volvo is 5560125790;
        // the trailing 1 is an intentional off-by-one). Skatteverket SRU
        // validators and receiving SIE4 consumers would reject this, so we
        // refuse at the boundary.
        org_number: '5560125791',
      },
      fiscalPeriod: {
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        name: 'Räkenskapsår 2026',
      },
    })

    expect(result.error).toBe('org_number_invalid')
    const rpcCreate = supabase.rpc.mock.calls.find(([name]) => name === 'create_company_with_owner')
    expect(rpcCreate).toBeUndefined()
  })

  it('refuses a VAT-registered company without an org number before any write', async () => {
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: { create_company_with_owner: { data: 'x' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'team-1',
      settings: {
        entity_type: 'aktiebolag',
        company_name: 'Testbolaget AB',
        vat_registered: true,
        moms_period: 'quarterly',
        // No org_number: the momsregistreringsnummer would have nothing to derive from.
      },
      fiscalPeriod: {
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        name: 'Räkenskapsår 2026',
      },
    })

    expect(result.error).toBe('Ett momsregistrerat företag behöver organisationsnummer.')
    expect(supabase.rpc.mock.calls.find(([name]) => name === 'create_company_with_owner')).toBeUndefined()
    expect(calls.some((c) => c.method === 'upsert' || c.method === 'insert')).toBe(false)
  })

  it('creates a company without an org number when it is not VAT-registered', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: {
        create_company_with_owner: { data: 'new-company-id' },
        seed_chart_of_accounts: { data: null },
      },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'team-1',
      settings: {
        entity_type: 'aktiebolag',
        company_name: 'Testbolaget AB',
        vat_registered: false,
        vat_number: null,
        moms_period: null,
      },
      fiscalPeriod: {
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        name: 'Räkenskapsår 2026',
      },
    })

    expect(result.error).toBeUndefined()
    expect(result.companyId).toBe('new-company-id')
  })
})

describe('createCompanyFromOnboarding: byrå team gating (WL-15)', () => {
  const baseParams = {
    settings: {
      entity_type: 'aktiebolag' as const,
      company_name: 'Klient AB',
    },
    fiscalPeriod: {
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      name: 'Räkenskapsår 2026',
    },
  }

  it('refuses a plain byrå MEMBER (creation is +1 on the byrå invoice)', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'byra' } } },
        team_members: { maybeSingle: { data: { role: 'member' } } },
      },
      rpcResults: { create_company_with_owner: { data: 'should-not-happen' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'byra-team',
      ...baseParams,
    })

    expect(result.error).toBe(
      'Endast byråns ägare och administratörer kan skapa klientbolag.',
    )
    const rpcCreate = supabase.rpc.mock.calls.find(
      ([name]) => name === 'create_company_with_owner',
    )
    expect(rpcCreate).toBeUndefined()
  })

  it('lets a byrå ADMIN create, with the explicit byrå team binding', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'byra' } } },
        team_members: { maybeSingle: { data: { role: 'admin' } } },
      },
      rpcResults: {
        create_company_with_owner: { data: 'client-company-id' },
        seed_chart_of_accounts: { data: null },
      },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'byra-team',
      ...baseParams,
    })

    // Response shape: the created company id, no error.
    expect(result).toEqual({ companyId: 'client-company-id', registeredOffice: null })

    // Team binding present: the RPC received the byrå team explicitly
    // (never ensure_user_team arbitrariness, WL-08/WL-15).
    const rpcCreate = supabase.rpc.mock.calls.find(
      ([name]) => name === 'create_company_with_owner',
    )
    expect(rpcCreate?.[1]).toMatchObject({ p_team_id: 'byra-team' })
  })

  it('keeps personal-team creation untouched (no role gate)', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'personal' } } },
      },
      rpcResults: {
        create_company_with_owner: { data: 'personal-company-id' },
        seed_chart_of_accounts: { data: null },
      },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'personal-team',
      ...baseParams,
    })

    expect(result).toEqual({ companyId: 'personal-company-id', registeredOffice: null })
  })
})

describe('createCompanyFromOnboarding: the byrå client question', () => {
  const params = {
    teamId: 'personal-team',
    settings: { entity_type: 'aktiebolag' as const, company_name: 'Ny AB' },
    fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
  }

  function personalTeam(user: { id: string; email?: string } = { id: 'user-1' }) {
    const built = buildSupabase({
      user,
      results: { teams: { maybeSingle: { data: { kind: 'personal' } } } },
      rpcResults: { create_company_with_owner: { data: 'new-company-id' } },
    })
    mockCreateClient.mockResolvedValue(built.supabase as never)
    return built
  }

  it("names the creator's byrå when the company landed outside every byrå", async () => {
    const { supabase } = personalTeam()
    byraMocks.byraForNewCompany.mockResolvedValue({ teamId: 'byra-1', teamName: 'Byrån AB' })

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: null, byraQuestion: { byraName: 'Byrån AB' } })
    // Read on the creator's own session, after the company exists.
    expect(byraMocks.byraForNewCompany).toHaveBeenCalledWith(supabase, 'user-1')
  })

  it('asks nothing when the creator runs no byrå', async () => {
    personalTeam()

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: null })
    expect(result.byraQuestion).toBeUndefined()
  })

  it("asks nothing about a client company created in the byrå's own Nytt klientbolag path", async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'byra' } } },
        team_members: { maybeSingle: { data: { role: 'owner' } } },
      },
      rpcResults: { create_company_with_owner: { data: 'client-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)
    byraMocks.byraForNewCompany.mockResolvedValue({ teamId: 'byra-team', teamName: 'Byrån AB' })

    const result = await createCompanyFromOnboarding({ ...params, teamId: 'byra-team' })

    expect(result).toEqual({ companyId: 'client-company-id', registeredOffice: null })
    expect(byraMocks.byraForNewCompany).not.toHaveBeenCalled()
  })

  it("asks nothing about a company a brand host put on the brand's byrå team", async () => {
    personalTeam({ id: 'user-1', email: 'grundare@example.se' })
    vi.mocked(headers).mockResolvedValueOnce(new Headers({ host: 'brand.example.se' }))
    brandMocks.resolveBrandByHost.mockResolvedValue({ id: 'brand-1', signupMode: 'invite_only' })
    brandMocks.isEmailOnBrandAllowlist.mockResolvedValue(true)
    const service = { rpc: vi.fn().mockResolvedValue({ data: 'brand-company-id', error: null }) }
    vi.mocked(createServiceClient).mockReturnValue(service as never)
    byraMocks.byraForNewCompany.mockResolvedValue({ teamId: 'byra-1', teamName: 'Byrån AB' })

    const result = await createCompanyFromOnboarding(params)

    expect(service.rpc).toHaveBeenCalledWith('create_company_for_brand_signup', expect.objectContaining({ p_brand_id: 'brand-1' }))
    expect(result).toEqual({ companyId: 'brand-company-id', registeredOffice: null })
    expect(byraMocks.byraForNewCompany).not.toHaveBeenCalled()
  })

  it('creates nothing, and asks for another try, when a brand host allowlist could not be read', async () => {
    const { supabase } = personalTeam({ id: 'user-1', email: 'grundare@example.se' })
    vi.mocked(headers).mockResolvedValueOnce(new Headers({ host: 'brand.example.se' }))
    brandMocks.resolveBrandByHost.mockResolvedValue({ id: 'brand-1', signupMode: 'invite_only' })
    brandMocks.isEmailOnBrandAllowlist.mockRejectedValue(credentialUnread('The signup allowlist', { message: 'TypeError: fetch failed', code: '' }))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(await createCompanyFromOnboarding(params)).toEqual({ error: 'Tillfälligt fel: försök igen om en stund.' })
    expect(supabase.rpc).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('still creates the company when the byrå cannot be read, without the question', async () => {
    personalTeam()
    byraMocks.byraForNewCompany.mockRejectedValue(new Error('byrå membership read failed: timeout'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: null })
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })
})

describe("createCompanyFromOnboarding: the byrå's client type", () => {
  const params = {
    teamId: 'team-1',
    settings: { entity_type: 'aktiebolag' as const, company_name: 'Klient AB' },
    fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
  }

  async function create(kind: 'byra' | 'personal', annualClient?: boolean, companies: Record<string, { error: unknown }> = {}) {
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind } } },
        team_members: { maybeSingle: { data: { role: 'owner' } } },
        companies,
      },
      rpcResults: { create_company_with_owner: { data: 'client-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)
    const result = await createCompanyFromOnboarding({ ...params, annualClient })
    // Each write with the filter that follows it: which company it marks.
    const marks = calls.flatMap((c, i) =>
      c.table === 'companies' && c.method === 'update' && 'byra_annual_client' in (c.args[0] as object)
        ? [[c.args[0], calls[i + 1]?.method, calls[i + 1]?.args]]
        : [],
    )
    return { result, marks }
  }

  it('marks the new client company as a year-end client when the byrå chose it', async () => {
    const { result, marks } = await create('byra', true)
    expect(result.companyId).toBe('client-company-id')
    expect(marks).toEqual([[{ byra_annual_client: true }, 'eq', ['id', 'client-company-id']]])
  })

  it('creates the company all the same when the type could not be saved', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result, marks } = await create('byra', true, { then: { error: { message: 'column does not exist' } } })
    expect(marks).toHaveLength(1)
    expect(result).toMatchObject({ companyId: 'client-company-id' })
    expect(result.error).toBeUndefined()
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('client type not saved'), expect.anything())
    logged.mockRestore()
  })

  it('writes nothing for an ongoing client, or for a company outside a byrå', async () => {
    expect((await create('byra', false)).marks).toEqual([])
    expect((await create('byra')).marks).toEqual([])
    expect((await create('personal', true)).marks).toEqual([])
  })
})

describe('createCompanyFromOnboarding: a company the user already has', () => {
  const params = {
    teamId: 'personal-team',
    settings: { entity_type: 'aktiebolag' as const, company_name: 'Acme AB', org_number: '556012-5790' },
    fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
  }

  /** A database that remembers: a company the RPC creates is one of the user's own from then on. */
  function rememberingDatabase() {
    const memberships: Array<{ role: string; companies: Record<string, unknown> }> = []
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'personal' } } },
        company_members: { then: { data: memberships } },
      },
    })
    supabase.rpc.mockImplementation((name: string) => {
      if (name !== 'create_company_with_owner') return Promise.resolve({ data: null, error: null })
      const n = memberships.length + 1
      const created_at = `2026-12-01T10:0${n}:00+00:00`
      memberships.push({
        role: 'owner',
        companies: { id: `company-${n}`, name: 'Acme AB', created_at, org_number: '5560125790', company_settings: null },
      })
      return Promise.resolve({ data: `company-${n}`, error: null })
    })
    mockCreateClient.mockResolvedValue(supabase as never)
    return { memberships, calls }
  }

  it('is not created again by a second attempt, from another tab or after a lost answer', async () => {
    const { memberships, calls } = rememberingDatabase()

    const first = await createCompanyFromOnboarding(params)
    const second = await createCompanyFromOnboarding(params)

    expect(first.companyId).toBe('company-1')
    expect(memberships).toHaveLength(1)
    expect(second).toEqual({
      error: 'company_exists',
      existingCompanies: [{ id: 'company-1', name: 'Acme AB', role: 'owner', created_at: '2026-12-01T10:01:00+00:00' }],
    })
    // The user's own live companies only.
    expect(calls).toContainEqual({ table: 'company_members', method: 'eq', args: ['user_id', 'user-1'] })
    expect(calls).toContainEqual({ table: 'company_members', method: 'is', args: ['companies.archived_at', null] })
  })

  it('gets a separate copy only beside the companies the user was shown', async () => {
    const { memberships } = rememberingDatabase()
    await createCompanyFromOnboarding(params)

    const copy = await createCompanyFromOnboarding({ ...params, besideCompanyIds: ['company-1'] })
    expect(copy.companyId).toBe('company-2')

    // The same choice sent again knows nothing about the copy it made.
    const repeated = await createCompanyFromOnboarding({ ...params, besideCompanyIds: ['company-1'] })
    expect(repeated.error).toBe('company_exists')
    expect(repeated.existingCompanies?.map((company) => company.id)).toEqual(['company-1', 'company-2'])
    expect(memberships).toHaveLength(2)
  })

  it('creates nothing when the companies the user has cannot be read', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: { company_members: { then: { error: { message: 'connection reset' } } } },
      rpcResults: { create_company_with_owner: { data: 'should-not-happen' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await createCompanyFromOnboarding(params)

    expect(result.companyId).toBeUndefined()
    expect(result.error).toBeTruthy()
    expect(supabase.rpc.mock.calls.find(([name]) => name === 'create_company_with_owner')).toBeUndefined()
    consoleError.mockRestore()
  })
})

// What the register said about the company (companies.tic_snapshot) is what the
// server was answered: the journey's own copy only says that it looked.
describe("createCompanyFromOnboarding: the register's answer", () => {
  const journeyLookup = {
    companyName: 'Acme AB',
    isCeased: false,
    address: { street: 'Storgatan 1', postalCode: '11122', city: 'Stockholm' },
    registration: { fTax: true, vat: true },
    bankAccounts: [],
    email: null,
    phone: null,
    sniCodes: [{ code: '62010', name: 'Dataprogrammering' }],
    fiscalYear: { startMonthDay: '01-01', endMonthDay: '12-31' },
    legalEntityType: 'AB',
    registrationDate: 0,
  }
  const params = {
    teamId: 'team-1',
    settings: {
      entity_type: 'aktiebolag',
      company_name: 'Acme AB',
      org_number: '5560125790',
    },
    fiscalPeriod: {
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      name: 'Räkenskapsår 2026',
    },
  }

  /** The person's session and the server's own client, each with its log. */
  function clients() {
    const session = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: {
        create_company_with_owner: { data: 'new-company-id' },
        seed_chart_of_accounts: { data: null },
      },
    })
    mockCreateClient.mockResolvedValue(session.supabase as never)
    const server = buildSupabase({ user: null })
    vi.mocked(createServiceClient).mockReturnValue(server.supabase as never)
    return { session, server }
  }

  afterEach(() => {
    vi.mocked(createServiceClient).mockReset()
  })

  /** The payloads of the companies updates that hold the register's answer. */
  const answersWritten = (calls: CapturedCall[]) =>
    calls
      .filter((c) => c.table === 'companies' && c.method === 'update')
      .map((c) => c.args[0] as Record<string, unknown>)
      .filter((payload) => 'tic_snapshot' in payload || 'tic_snapshot_fetched_at' in payload)

  it('keeps what the register answered the server, stored by the server', async () => {
    const { session, server } = clients()
    const registered = { ...journeyLookup, companyName: 'Acme i registret AB' }
    registryMocks.lookup.mockResolvedValue({ status: 'found', result: registered })

    const result = await createCompanyFromOnboarding({ ...params, ticLookup: journeyLookup })

    expect(result.companyId).toBe('new-company-id')
    // One lookup of the number the company is created with, charged to
    // onboarding.
    expect(registryMocks.lookup.mock.calls).toEqual([['5560125790', { purpose: 'onboarding_lookup', subject: null }]])
    const written = answersWritten(server.calls)
    expect(written).toEqual([{ tic_snapshot: registered, tic_snapshot_fetched_at: expect.any(String) }])
    expect(server.calls).toContainEqual({ table: 'companies', method: 'eq', args: ['id', 'new-company-id'] })
    expect(answersWritten(session.calls)).toEqual([])
    expect(deadlineMocks.regenerate).toHaveBeenCalledWith(
      session.supabase,
      'new-company-id',
      expect.objectContaining({ entity_type: 'aktiebolag' }),
    )
  })

  it.each([
    ['does not know the company', { status: 'not_found' }],
    ['gives no answer', { status: 'unavailable', reason: 'rate_limited' }],
  ])('creates the company with no answer stored when the register %s', async (_label, outcome) => {
    const { session, server } = clients()
    registryMocks.lookup.mockResolvedValue(outcome)

    const result = await createCompanyFromOnboarding({ ...params, ticLookup: journeyLookup })

    expect(result.companyId).toBe('new-company-id')
    expect(answersWritten(server.calls)).toEqual([])
    expect(answersWritten(session.calls)).toEqual([])
  })

  it('creates the company when the answer cannot be stored', async () => {
    const { session } = clients()
    const failing = buildSupabase({ user: null, results: { companies: { then: { error: { message: 'timeout' } } } } })
    vi.mocked(createServiceClient).mockReturnValue(failing.supabase as never)
    registryMocks.lookup.mockResolvedValue({ status: 'found', result: journeyLookup })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await createCompanyFromOnboarding({ ...params, ticLookup: journeyLookup })

    expect(result.companyId).toBe('new-company-id')
    expect(answersWritten(failing.calls)).toHaveLength(1)
    expect(session.calls.some((c) => c.method === 'delete')).toBe(false)
    expect(failing.calls.some((c) => c.method === 'delete')).toBe(false)
  })

  it('rolls back company creation, as the server, when automatic deadlines cannot be created', async () => {
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: {
        create_company_with_owner: { data: 'new-company-id' },
        seed_chart_of_accounts: { data: null },
      },
    })
    mockCreateClient.mockResolvedValue(supabase as never)
    const server = buildSupabase({ user: null })
    vi.mocked(createServiceClient).mockReturnValueOnce(server.supabase as never)
    deadlineMocks.regenerate.mockRejectedValueOnce(new Error('deadline insert failed'))

    const result = await createCompanyFromOnboarding({
      teamId: 'team-1',
      settings: {
        entity_type: 'aktiebolag',
        company_name: 'Acme AB',
      },
      fiscalPeriod: {
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        name: 'Räkenskapsår 2026',
      },
    })

    expect(result).toEqual({ error: 'Kunde inte skapa skattedeadlines. Försök igen.' })
    const deletedBy = (log: CapturedCall[]) => log.filter((c) => c.method === 'delete').map((c) => c.table)
    expect(deletedBy(server.calls)).toEqual([
      'company_settings',
      'fiscal_periods',
      'chart_of_accounts',
      'company_members',
      'companies',
    ])
    expect(deletedBy(calls)).toEqual([])
    expect(mockSetActiveCompany).not.toHaveBeenCalled()
  })

  it('asks and stores nothing when the journey found no company (manual signup)', async () => {
    const { session, server } = clients()

    // ticLookup intentionally omitted
    const result = await createCompanyFromOnboarding(params)

    expect(result.companyId).toBe('new-company-id')
    expect(registryMocks.lookup).not.toHaveBeenCalled()
    expect(answersWritten(session.calls)).toEqual([])
    expect(answersWritten(server.calls)).toEqual([])
  })

  it('does NOT call the heavy /profile endpoint at signup (regression: was 13 calls/signup)', async () => {
    // The signup path used to call ensureTicSnapshot which fetches /profile.
    // We removed it because it timed out 100% of the time, costing 13 Lens
    // calls each. This test prevents anyone from re-adding it by checking
    // that fetch is never invoked during the action, and that what the
    // register is asked is the single lookup, once.
    vi.stubGlobal('fetch', vi.fn())
    clients()
    registryMocks.lookup.mockResolvedValue({ status: 'found', result: journeyLookup })

    await createCompanyFromOnboarding({ ...params, ticLookup: journeyLookup })

    expect(fetch).not.toHaveBeenCalled()
    expect(registryMocks.lookup).toHaveBeenCalledTimes(1)
  })
})


describe('createCompanyFromOnboarding: säte from the register', () => {
  const params = {
    teamId: 'team-1',
    settings: {
      entity_type: 'aktiebolag',
      company_name: 'Acme AB',
      org_number: '5560125790',
      // The postal town of the registered address, as the journey fills it.
      city: 'Postorten',
    },
    fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
  }

  function settingsUpsert(calls: CapturedCall[]): Record<string, unknown> {
    const upsert = calls.find((c) => c.table === 'company_settings' && c.method === 'upsert')
    expect(upsert).toBeDefined()
    return upsert!.args[0] as Record<string, unknown>
  }

  it("saves SCB's Säteskommun as registered_office and returns it, keeping city the postal town", async () => {
    scbMocks.configured = true
    scbMocks.lookupByOrgNumber.mockResolvedValue({
      found: true,
      peOrgNr: '165560125790',
      row: {},
      facts: [
        { field: 'postal_address', value: { street: 'Box 1', co: null, postal_code: '11122', city: 'POSTORTEN' } },
        { field: 'seat', value: { municipality_code: '0180', county_code: '01', municipality: 'Sateskommunen', county: 'Länet' } },
      ],
      fetchedAt: '2026-10-03T00:00:00.000Z',
    })
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: { create_company_with_owner: { data: 'new-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: 'Sateskommunen' })
    expect(scbMocks.lookupByOrgNumber).toHaveBeenCalledWith('5560125790')
    const saved = settingsUpsert(calls)
    expect(saved.registered_office).toBe('Sateskommunen')
    expect(saved.city).toBe('Postorten')
  })

  it('never fills säte from the postal town when the register has no answer', async () => {
    scbMocks.configured = true
    scbMocks.lookupByOrgNumber.mockRejectedValue(new Error('SCB svarade 503'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: { create_company_with_owner: { data: 'new-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: null })
    expect(settingsUpsert(calls).registered_office).toBeUndefined()
  })
})

describe('createCompanyFromOnboarding: vacation year', () => {
  it('leaves the vacation year to the column default, the statutory 1 April to 31 March', async () => {
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: { create_company_with_owner: { data: 'new-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({
      teamId: 'team-1',
      settings: { entity_type: 'aktiebolag', company_name: 'Ny AB' },
      fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
    })

    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: null })
    const upsert = calls.find((c) => c.table === 'company_settings' && c.method === 'upsert')
    expect(upsert).toBeDefined()
    expect(upsert!.args[0]).not.toHaveProperty('salary_vacation_year_basis')
  })
})

describe('createCompanyFromOnboarding: first-session books gate', () => {
  const params = {
    teamId: 'personal-team',
    settings: { entity_type: 'aktiebolag' as const, company_name: 'Ny AB' },
    fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
  }

  function gateCookieSets() {
    return cookieMocks.set.mock.calls.filter(([name]) => name === 'gnubok-books-gate')
  }

  it("arms the gate for the user's first company", async () => {
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'personal' } } },
        company_members: { limit: { data: [] } },
      },
      rpcResults: { create_company_with_owner: { data: 'first-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'first-company-id', registeredOffice: null })
    expect(gateCookieSets()).toHaveLength(1)
    expect(gateCookieSets()[0][1]).toBe('first-company-id')
    // Archived companies do not count as a company the user already has.
    expect(calls).toContainEqual({ table: 'company_members', method: 'is', args: ['companies.archived_at', null] })
    expect(calls).toContainEqual({ table: 'company_members', method: 'eq', args: ['user_id', 'user-1'] })
  })

  it('never arms the gate when the user already has a live company (added from inside the app)', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'personal' } } },
        company_members: { limit: { data: [{ company_id: 'existing-company' }] } },
      },
      rpcResults: { create_company_with_owner: { data: 'second-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'second-company-id', registeredOffice: null })
    expect(gateCookieSets()).toHaveLength(0)
  })

  it('never arms the gate for a client company created under a byrå team', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'byra' } } },
        team_members: { maybeSingle: { data: { role: 'owner' } } },
        company_members: { limit: { data: [] } },
      },
      rpcResults: { create_company_with_owner: { data: 'client-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding({ ...params, teamId: 'byra-team' })

    expect(result).toEqual({ companyId: 'client-company-id', registeredOffice: null })
    expect(gateCookieSets()).toHaveLength(0)
  })

  it('does not arm the gate when the membership read fails', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'personal' } } },
        company_members: { limit: { error: { message: 'connection reset' } } },
      },
      rpcResults: { create_company_with_owner: { data: 'new-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    const result = await createCompanyFromOnboarding(params)

    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: null })
    expect(gateCookieSets()).toHaveLength(0)
  })

  it('ignores a client that still asks for the gate on a second company', async () => {
    const { supabase } = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'personal' } } },
        company_members: { limit: { data: [{ company_id: 'existing-company' }] } },
      },
      rpcResults: { create_company_with_owner: { data: 'second-company-id' } },
    })
    mockCreateClient.mockResolvedValue(supabase as never)

    // An older client bundle still sends the removed flag during a deploy.
    await createCompanyFromOnboarding({ ...params, booksGate: true } as Parameters<typeof createCompanyFromOnboarding>[0])

    expect(gateCookieSets()).toHaveLength(0)
  })
})

describe('createCompanyFromOnboarding: the profile derived from the legal form', () => {
  const params = (entityType: string) => ({
    teamId: 'team-1',
    settings: { entity_type: entityType, company_name: 'Ny Firma' },
    fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
  })

  function setup(teamKind: 'personal' | 'byra') {
    const built = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: teamKind } } },
        team_members: { maybeSingle: { data: { role: 'owner' } } },
      },
      rpcResults: { create_company_with_owner: { data: 'new-company-id' }, seed_chart_of_accounts: { data: null } },
    })
    mockCreateClient.mockResolvedValue(built.supabase as never)
    const profileWrites = () =>
      built.calls
        .filter((c) => c.table === 'companies' && c.method === 'update')
        .map((c) => c.args[0] as Record<string, unknown>)
        .filter((row) => 'suggested_profile_id' in row)
    return { ...built, profileWrites }
  }

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('records the derived profile as a suggestion only, while PROFILES_APPLY_ON_SIGNUP is off', async () => {
    vi.stubEnv('PROFILES_APPLY_ON_SIGNUP', '')
    const { profileWrites } = setup('personal')
    const result = await createCompanyFromOnboarding(params('aktiebolag'))
    expect(result.companyId).toBe('new-company-id')
    expect(profileWrites()).toEqual([
      { suggested_profile_id: 'limited-company-no-employees', suggested_profile_version: 1, profile_id: null, profile_version: null },
    ])
  })

  it.each([
    ['enskild_firma', 'sole-trader'],
    ['ideell_forening', 'association'],
  ])('derives %s -> %s', async (entityType, profile) => {
    vi.stubEnv('PROFILES_APPLY_ON_SIGNUP', '')
    vi.stubEnv('NEXT_PUBLIC_IDEELL_FORENING_ENABLED', 'true')
    const { profileWrites } = setup('personal')
    await createCompanyFromOnboarding(params(entityType))
    expect(profileWrites()).toEqual([
      { suggested_profile_id: profile, suggested_profile_version: 1, profile_id: null, profile_version: null },
    ])
  })

  it('applies the derived profile on public signup once the instance sets PROFILES_APPLY_ON_SIGNUP', async () => {
    vi.stubEnv('PROFILES_APPLY_ON_SIGNUP', 'true')
    const { profileWrites } = setup('personal')
    await createCompanyFromOnboarding(params('enskild_firma'))
    expect(profileWrites()).toEqual([
      { suggested_profile_id: 'sole-trader', suggested_profile_version: 1, profile_id: 'sole-trader', profile_version: 1 },
    ])
  })

  it('never applies it to a byrå client company, even with the flag on: the byrå picks in its invite form', async () => {
    vi.stubEnv('PROFILES_APPLY_ON_SIGNUP', 'true')
    const { profileWrites } = setup('byra')
    await createCompanyFromOnboarding(params('aktiebolag'))
    expect(profileWrites()).toEqual([
      { suggested_profile_id: 'limited-company-no-employees', suggested_profile_version: 1, profile_id: null, profile_version: null },
    ])
  })

  it('still creates the company when the suggestion cannot be written', async () => {
    vi.stubEnv('PROFILES_APPLY_ON_SIGNUP', '')
    const built = buildSupabase({
      user: { id: 'user-1' },
      results: {
        teams: { maybeSingle: { data: { kind: 'personal' } } },
        companies: { update: { error: { message: 'column "suggested_profile_id" does not exist' } } },
      },
      rpcResults: { create_company_with_owner: { data: 'new-company-id' }, seed_chart_of_accounts: { data: null } },
    })
    mockCreateClient.mockResolvedValue(built.supabase as never)
    const result = await createCompanyFromOnboarding(params('aktiebolag'))
    expect(result).toEqual({ companyId: 'new-company-id', registeredOffice: null })
  })
})

describe('createCompanyFromOnboarding: the räkenskapsår is checked on the server', () => {
  // The journey works the dates out in the browser. The server asks the one
  // rule (checkPeriodDuration) itself before it writes anything.
  async function create(settings: Record<string, unknown>, startDate: string, endDate: string) {
    const { supabase, calls } = buildSupabase({
      user: { id: 'user-1' },
      rpcResults: {
        create_company_with_owner: { data: 'new-company-id' },
        seed_chart_of_accounts: { data: null },
      },
    })
    mockCreateClient.mockResolvedValue(supabase as never)
    const result = await createCompanyFromOnboarding({
      teamId: 'team-1',
      settings: { company_name: 'Testbolaget AB', vat_registered: false, ...settings },
      fiscalPeriod: { startDate, endDate, name: 'Första räkenskapsåret' },
    })
    return {
      result,
      companyCreated: supabase.rpc.mock.calls.some(([name]) => name === 'create_company_with_owner'),
      periodWrite: calls.find((c) => c.table === 'fiscal_periods' && c.method === 'upsert')?.args[0],
    }
  }

  const firstYear: Record<string, unknown> = { entity_type: 'aktiebolag', is_first_fiscal_year: true }

  const refused: Array<[label: string, settings: Record<string, unknown>, startDate: string, endDate: string]> = [
    ['a first year of 19 months', firstYear, '2026-06-15', '2027-12-31'],
    ['an end that is not the last of a month', firstYear, '2026-09-01', '2027-12-30'],
    ['an end before the start', firstYear, '2026-09-01', '2026-08-31'],
    ['a date that does not exist', firstYear, '2026-02-30', '2026-12-31'],
    ['a date in another shape', firstYear, '1/9 2026', '2026-12-31'],
    ['a mid-month start on a year that is not the first', { entity_type: 'aktiebolag' }, '2026-01-15', '2026-12-31'],
    [
      'a first year ending in June for a form bound to the calendar year',
      { entity_type: 'enskild_firma', is_first_fiscal_year: true },
      '2026-09-01',
      '2027-06-30',
    ],
  ]
  for (const [label, settings, startDate, endDate] of refused) {
    it(`refuses ${label} before any write`, async () => {
      const { result, companyCreated, periodWrite } = await create(settings, startDate, endDate)
      expect(result).toEqual({ error: 'period_invalid' })
      expect(companyCreated).toBe(false)
      expect(periodWrite).toBeUndefined()
    })
  }

  it('creates an extended first year of 18 months from a mid-month start', async () => {
    const { result, periodWrite } = await create(firstYear, '2026-07-15', '2027-12-31')
    expect(result.error).toBeUndefined()
    expect(result.companyId).toBe('new-company-id')
    expect(periodWrite).toMatchObject({ period_start: '2026-07-15', period_end: '2027-12-31' })
  })

  it('creates an extended first year to 31 December for a form bound to the calendar year', async () => {
    const { result, periodWrite } = await create(
      { entity_type: 'enskild_firma', is_first_fiscal_year: true },
      '2026-09-10',
      '2027-12-31',
    )
    expect(result.error).toBeUndefined()
    expect(periodWrite).toMatchObject({ period_start: '2026-09-10', period_end: '2027-12-31' })
  })

  it('creates a shortened first year, which has no minimum length', async () => {
    const { result, periodWrite } = await create(firstYear, '2026-11-20', '2026-12-31')
    expect(result.error).toBeUndefined()
    expect(periodWrite).toMatchObject({ period_start: '2026-11-20', period_end: '2026-12-31' })
  })

  it('creates a first year of one day for a company registered on 31 December', async () => {
    const { result, periodWrite } = await create(firstYear, '2026-12-31', '2026-12-31')
    expect(result.error).toBeUndefined()
    expect(periodWrite).toMatchObject({ period_start: '2026-12-31', period_end: '2026-12-31' })
  })

  it('refuses a year of one day that is not the first', async () => {
    const { result, companyCreated } = await create({ entity_type: 'aktiebolag' }, '2026-12-31', '2026-12-31')
    expect(result).toEqual({ error: 'period_invalid' })
    expect(companyCreated).toBe(false)
  })
})
