import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  companyEchoFromContext,
  companyEchoPayload,
  effectiveCompanyRestriction,
  isCompanyAllowed,
  isCompanyDependentTool,
  isOperationScopedTool,
  isScopedTool,
  listAccessibleCompanies,
  listPendingOperationCompanies,
  parseCompanyPin,
  parseScopeArgument,
  projectToolInputSchema,
  resolveMcpCompanyContext,
  resolveMcpCompanyScope,
  resolveOperationCompanyId,
} from '../company-routing'

const DEFAULT_COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_COMPANY_ID = '22222222-2222-4222-8222-222222222222'
const OPERATION_ID = '99999999-9999-4999-8999-999999999999'

const getMultiUserStateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>(
    '@/lib/entitlements/multi-user',
  )
  return {
    ...actual,
    getMultiUserState: (...args: unknown[]) => getMultiUserStateMock(...args),
  }
})

const resolveCompanyScopeMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/portfolio/scope', () => ({
  resolveCompanyScope: (...args: unknown[]) => resolveCompanyScopeMock(...args),
  SCOPE_MAX_COMPANIES: 25,
}))

const getUserCompaniesMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/company/context', () => ({
  getUserCompanies: (...args: unknown[]) => getUserCompaniesMock(...args),
}))

// Only the error level is swapped, to see the line a failed routing read leaves.
const logErrorMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base?: Parameters<typeof actual.createLogger>[1]) => ({
      ...actual.createLogger(module, base),
      error: logErrorMock,
    }),
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  getMultiUserStateMock.mockResolvedValue({ state: 'entitled', graceEndsAt: null })
})

function membershipClient(result: { data: unknown; error: unknown }) {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    is: vi.fn(() => chain),
    maybeSingle: vi.fn().mockResolvedValue(result),
  }
  return { client: { from: vi.fn(() => chain) }, chain }
}

describe('scoped and operation-scoped tool classification', () => {
  it('scoped tools are company-independent for the dispatcher and get no company_id property', () => {
    for (const name of [
      'gnubok_client_overview',
      'gnubok_portfolio_readiness',
      'gnubok_run_across_companies',
      'gnubok_stage_across_companies',
    ]) {
      expect(isScopedTool(name)).toBe(true)
      expect(isCompanyDependentTool(name)).toBe(false)
      const projected = projectToolInputSchema({ name, inputSchema: { type: 'object', properties: {} } })
      expect((projected.properties as Record<string, unknown>).company_id).toBeUndefined()
    }
    expect(isScopedTool('gnubok_list_invoices')).toBe(false)
  })

  it('approve and reject are operation-scoped, other tools are not', () => {
    expect(isOperationScopedTool('gnubok_approve_pending_operation')).toBe(true)
    expect(isOperationScopedTool('gnubok_reject_pending_operation')).toBe(true)
    expect(isOperationScopedTool('gnubok_list_pending_operations')).toBe(false)
  })
})

describe('parseScopeArgument', () => {
  it('defaults to an empty input and accepts the documented shapes', () => {
    expect(parseScopeArgument(undefined)).toEqual({})
    expect(parseScopeArgument('all')).toEqual({ companies: 'all' })
    expect(parseScopeArgument('team')).toEqual({ companies: 'team' })
    expect(parseScopeArgument([OTHER_COMPANY_ID])).toEqual({ companies: [OTHER_COMPANY_ID] })
    expect(
      parseScopeArgument({ companies: [OTHER_COMPANY_ID], exclude: [DEFAULT_COMPANY_ID] })
    ).toEqual({ companies: [OTHER_COMPANY_ID], exclude: [DEFAULT_COMPANY_ID] })
    expect(parseScopeArgument({ companies: 'team' })).toEqual({ companies: 'team' })
  })

  it('rejects malformed shapes with VALIDATION_ERROR', () => {
    for (const bad of ['everything', 42, { companies: 'mine' }, { companies: ['not-a-uuid'] }, { exclude: 'x' }]) {
      expect(() => parseScopeArgument(bad)).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
    }
  })
})

describe('companyEchoPayload', () => {
  const echo = { company_id: OTHER_COMPANY_ID, name: 'Other AB', org_number: null, is_default: false }

  it('puts the company first in the text payload', () => {
    const payload = companyEchoPayload({ count: 1, rows: [] }, echo)
    expect(Object.keys(payload as object)).toEqual(['company', 'count', 'rows'])
    expect(payload).toEqual({ company: echo, count: 1, rows: [] })
  })

  it('leaves results that already carry a company key, arrays and scalars alone', () => {
    const own = { company: { id: 'x' }, other: 1 }
    expect(companyEchoPayload(own, echo)).toBe(own)
    const list = [1, 2]
    expect(companyEchoPayload(list, echo)).toBe(list)
    expect(companyEchoPayload('text', echo)).toBe('text')
    expect(companyEchoPayload(null, echo)).toBeNull()
  })
})

describe('resolveMcpCompanyContext display name', () => {
  it('prefers the settings display name over companies.name', async () => {
    const { client } = membershipClient({
      data: {
        company_id: OTHER_COMPANY_ID,
        role: 'admin',
        companies: { archived_at: null, name: 'Legal Name AB', company_settings: { company_name: 'Display AB' } },
      },
      error: null,
    })
    const context = await resolveMcpCompanyContext({
      supabase: client as never,
      userId: 'user-1',
      defaultCompanyId: DEFAULT_COMPANY_ID,
      requestedCompanyId: OTHER_COMPANY_ID,
    })
    expect(context).toEqual({
      companyId: OTHER_COMPANY_ID,
      companyName: 'Display AB',
      orgNumber: null,
      role: 'admin',
      isDefault: false,
      keyAccess: 'write',
    })
    expect(companyEchoFromContext(context)).toEqual({ company_id: OTHER_COMPANY_ID, name: 'Display AB', org_number: null, is_default: false })
  })

  it('falls back to companies.name, an array-shaped embed, then the id', async () => {
    const arrayShaped = membershipClient({
      data: {
        company_id: OTHER_COMPANY_ID,
        role: 'owner',
        companies: [{ archived_at: null, name: 'Legal Name AB', company_settings: [] }],
      },
      error: null,
    })
    const fromArray = await resolveMcpCompanyContext({
      supabase: arrayShaped.client as never,
      userId: 'user-1',
      defaultCompanyId: OTHER_COMPANY_ID,
      requestedCompanyId: OTHER_COMPANY_ID,
    })
    expect(fromArray.companyName).toBe('Legal Name AB')
    expect(fromArray.isDefault).toBe(true)

    const bare = membershipClient({ data: { company_id: OTHER_COMPANY_ID, role: 'owner' }, error: null })
    const fromBare = await resolveMcpCompanyContext({
      supabase: bare.client as never,
      userId: 'user-1',
      defaultCompanyId: null,
      requestedCompanyId: OTHER_COMPANY_ID,
    })
    expect(fromBare.companyName).toBe(OTHER_COMPANY_ID)
  })
})

describe('companyEchoFromContext org_number', () => {
  const orgNumberShown = (orgNumber: string | null) =>
    companyEchoFromContext({
      companyId: OTHER_COMPANY_ID,
      companyName: 'Other AB',
      orgNumber,
      role: 'owner',
      isDefault: false,
      keyAccess: 'write',
    }).org_number

  it('shows a legal person\'s number as stored', () => {
    expect(orgNumberShown('5560125790')).toBe('5560125790')
    expect(orgNumberShown('556012-5790')).toBe('556012-5790')
    expect(orgNumberShown(null)).toBeNull()
  })

  it('never shows an enskild firma\'s whole number: it is the owner\'s personnummer', () => {
    expect(orgNumberShown('8001011239')).toBe('800101XXXX')
    expect(orgNumberShown('19800101-1239')).toBe('800101XXXX')
    // A coordination number, and a birth date under an organisation's century.
    expect(orgNumberShown('8001611239')).toBe('800161XXXX')
    expect(orgNumberShown('168001011239')).toBe('800101XXXX')
    // A registration number: the personnummer and a serial.
    expect(orgNumberShown('1980010112390001')).toBe('800101XXXX')
  })

  it('shows nothing for a stored value that reads as no number', () => {
    expect(orgNumberShown('80010112390001')).toBeNull()
    expect(orgNumberShown('ägare 800101-1239')).toBeNull()
  })
})

describe('resolveOperationCompanyId', () => {
  const caller = { userId: 'user-1' }

  /**
   * The operation row and the person's live membership in its company, each
   * behind its own table (readLiveMembership answers null for a company that
   * is archived or where the person is not a member).
   */
  function routingClient(operation: unknown, membership: { data: unknown; error: unknown }) {
    const chainOf = (result: { data: unknown; error: unknown }) => {
      const chain: Record<string, ReturnType<typeof vi.fn>> = {}
      Object.assign(chain, {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        maybeSingle: vi.fn().mockResolvedValue(result),
      })
      return chain
    }
    const operations = chainOf({ data: operation, error: null })
    const members = chainOf(membership)
    const client = { from: vi.fn((table: string) => (table === 'pending_operations' ? operations : members)) }
    return { client, operations, members }
  }
  const member = (role: string) => ({
    data: { company_id: OTHER_COMPANY_ID, role, companies: { archived_at: null, name: 'Other AB' } },
    error: null,
  })
  const notMember = { data: null, error: null }

  it('returns the row company when the caller reaches its pending operations, a viewer included', async () => {
    for (const role of ['owner', 'admin', 'member', 'viewer']) {
      const { client, operations } = routingClient({ company_id: OTHER_COMPANY_ID }, member(role))
      await expect(resolveOperationCompanyId(client as never, OPERATION_ID, caller)).resolves.toBe(OTHER_COMPANY_ID)
      expect(operations.eq).toHaveBeenCalledWith('id', OPERATION_ID)
    }
  })

  it.each([
    ['the person is not a member, or the company is archived', notMember, {}],
    ['the role is invoicing-only', member('invoicer'), {}],
    ['the key is not allowed there', member('owner'), { allowedCompanyIds: [DEFAULT_COMPANY_ID] }],
  ])('returns null, as for an unknown id, when %s', async (_case, membership, reach) => {
    const { client } = routingClient({ company_id: OTHER_COMPANY_ID }, membership)
    await expect(resolveOperationCompanyId(client as never, OPERATION_ID, { ...caller, ...reach })).resolves.toBeNull()
  })

  describe('an operation this connection staged itself', () => {
    const keyCaller = { userId: 'user-1', apiKeyId: 'key-1' }
    const staged = (stager: { user_id: string; actor_id: string | null }) => ({ company_id: OTHER_COMPANY_ID, ...stager })

    it('goes to its company whatever the role, so the role gate there answers', async () => {
      const { client } = routingClient(staged({ user_id: 'user-1', actor_id: 'key-1' }), member('invoicer'))
      await expect(resolveOperationCompanyId(client as never, OPERATION_ID, keyCaller)).resolves.toBe(OTHER_COMPANY_ID)
    })

    it.each([
      ['another key of the same person staged it', { user_id: 'user-1', actor_id: 'key-2' }, keyCaller],
      ['this key staged it for another person', { user_id: 'user-2', actor_id: 'key-1' }, keyCaller],
      ['no credential staged it and the caller has none', { user_id: 'user-1', actor_id: null }, { userId: 'user-1', apiKeyId: null }],
    ])('stays out of reach under that role, as an unknown id, when %s', async (_case, stager, who) => {
      const { client } = routingClient(staged(stager), member('invoicer'))
      await expect(resolveOperationCompanyId(client as never, OPERATION_ID, who)).resolves.toBeNull()
    })

    it.each([
      ['the person is not a member, or the company is archived', notMember, {}],
      ['the key is not allowed there', member('owner'), { allowedCompanyIds: [DEFAULT_COMPANY_ID] }],
    ])('keeps the rest of the reach: null when %s', async (_case, membership, reach) => {
      const { client } = routingClient(staged({ user_id: 'user-1', actor_id: 'key-1' }), membership)
      await expect(resolveOperationCompanyId(client as never, OPERATION_ID, { ...keyCaller, ...reach })).resolves.toBeNull()
    })
  })

  it('answers a failed membership read as retryable and logs it, never as not found', async () => {
    const { client } = routingClient(
      { company_id: OTHER_COMPANY_ID },
      { data: null, error: { message: 'canceling statement due to statement timeout' } },
    )
    await expect(resolveOperationCompanyId(client as never, OPERATION_ID, caller)).rejects.toMatchObject({
      code: 'TRANSIENT_ERROR',
    })
    expect(logErrorMock).toHaveBeenCalledWith(
      expect.stringMatching(/membership/),
      expect.objectContaining({ message: expect.stringMatching(/statement timeout/) }),
      { companyId: OTHER_COMPANY_ID },
    )
  })

  it('answers an operation read that answers an error as retryable, never as an unknown id', async () => {
    const { client, operations, members } = routingClient({ company_id: OTHER_COMPANY_ID }, member('owner'))
    operations.maybeSingle.mockResolvedValue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    await expect(resolveOperationCompanyId(client as never, OPERATION_ID, caller)).rejects.toMatchObject({ code: 'TRANSIENT_ERROR' })
    expect(members.maybeSingle).not.toHaveBeenCalled()
  })

  it('returns null when the seat gate pauses the person in that company', async () => {
    vi.stubEnv('MULTI_USER_SEAT_GATE', 'true')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    try {
      getMultiUserStateMock.mockResolvedValue({ state: 'frozen', graceEndsAt: null })
      const { client } = routingClient({ company_id: OTHER_COMPANY_ID }, member('member'))
      await expect(resolveOperationCompanyId(client as never, OPERATION_ID, caller)).resolves.toBeNull()
      expect(getMultiUserStateMock).toHaveBeenCalledWith(client, OTHER_COMPANY_ID)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('returns null for a malformed id or an unknown row, reading no membership', async () => {
    const { client, members } = routingClient(null, member('owner'))
    await expect(resolveOperationCompanyId(client as never, 'nope', caller)).resolves.toBeNull()
    await expect(resolveOperationCompanyId(client as never, undefined, caller)).resolves.toBeNull()
    await expect(resolveOperationCompanyId(client as never, OPERATION_ID, caller)).resolves.toBeNull()
    expect(members.maybeSingle).not.toHaveBeenCalled()
  })

  it('answers an operation lookup that throws as retryable, never as an unknown id', async () => {
    const throwing = { from: vi.fn(() => { throw new Error('fetch failed') }) }
    await expect(resolveOperationCompanyId(throwing as never, OPERATION_ID, caller)).rejects.toMatchObject({
      code: 'TRANSIENT_ERROR',
    })
  })
})

describe('resolveMcpCompanyScope', () => {
  const scoped = (companyId: string, role: string) => ({
    companyId,
    name: `${role} AB`,
    orgNumber: null,
    entityType: 'AB',
    role,
    teamId: null,
  })

  it('returns the lib scope as is: the seat gate lives in the shared resolver, not in this wrapper', async () => {
    const resolved = {
      companies: [scoped(DEFAULT_COMPANY_ID, 'owner')],
      truncated: false,
      remainingCompanyIds: [],
      unresolved: [],
      dormant: [OTHER_COMPANY_ID],
      team: null,
    }
    resolveCompanyScopeMock.mockResolvedValue(resolved)

    const scope = await resolveMcpCompanyScope({
      supabase: {} as never,
      userId: 'user-1',
      scope: { companies: 'all' },
    })

    expect(resolveCompanyScopeMock).toHaveBeenCalledWith({}, 'user-1', { companies: 'all' })
    expect(getMultiUserStateMock).not.toHaveBeenCalled()
    expect(scope).toEqual(resolved)
  })

  it('passes an undefined scope through as an empty input', async () => {
    resolveCompanyScopeMock.mockResolvedValue({
      companies: [],
      truncated: false,
      remainingCompanyIds: [],
      unresolved: [],
      dormant: [],
      team: null,
    })
    const scope = await resolveMcpCompanyScope({ supabase: {} as never, userId: 'user-1', scope: undefined })
    expect(resolveCompanyScopeMock).toHaveBeenCalledWith({}, 'user-1', {})
    expect(scope.dormant).toEqual([])
  })
})

describe('listAccessibleCompanies', () => {
  it('returns id and display name for non-archived memberships and never throws', async () => {
    getUserCompaniesMock.mockResolvedValue([
      { company_id: DEFAULT_COMPANY_ID, companies: { id: DEFAULT_COMPANY_ID, name: 'Legal AB', archived_at: null } },
      { company_id: OTHER_COMPANY_ID, companies: { id: OTHER_COMPANY_ID, name: 'Gone AB', archived_at: '2026-01-01' } },
    ])
    const rangeMock = vi.fn().mockResolvedValue({
      data: [{ company_id: DEFAULT_COMPANY_ID, company_name: 'Display AB' }],
      error: null,
    })
    const supabase = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({ in: vi.fn(() => ({ order: vi.fn(() => ({ range: rangeMock })) })) })),
      })),
    }
    await expect(listAccessibleCompanies(supabase as never, 'user-1')).resolves.toEqual([
      { company_id: DEFAULT_COMPANY_ID, name: 'Display AB' },
    ])

    getUserCompaniesMock.mockRejectedValue(new Error('down'))
    await expect(listAccessibleCompanies(supabase as never, 'user-1')).resolves.toEqual([])
  })

  it('leaves out a company paused for this user by the seat gate, as every scoped read does', async () => {
    vi.stubEnv('MULTI_USER_SEAT_GATE', 'true')
    try {
      getUserCompaniesMock.mockResolvedValue([
        { company_id: DEFAULT_COMPANY_ID, role: 'owner', companies: { id: DEFAULT_COMPANY_ID, name: 'Owned AB', archived_at: null } },
        { company_id: OTHER_COMPANY_ID, role: 'member', companies: { id: OTHER_COMPANY_ID, name: 'Frozen AB', archived_at: null } },
      ])
      getMultiUserStateMock.mockResolvedValue({ state: 'frozen', graceEndsAt: null })
      const rangeMock = vi.fn().mockResolvedValue({ data: [], error: null })
      const supabase = {
        from: vi.fn(() => ({
          select: vi.fn(() => ({ in: vi.fn(() => ({ order: vi.fn(() => ({ range: rangeMock })) })) })),
        })),
      }

      await expect(listAccessibleCompanies(supabase as never, 'user-1')).resolves.toEqual([
        { company_id: DEFAULT_COMPANY_ID, name: 'Owned AB' },
      ])
      expect(getMultiUserStateMock).toHaveBeenCalledWith(supabase, OTHER_COMPANY_ID)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('narrows by role only when asked: the pending-operation reach leaves out the invoicing-only role', async () => {
    getUserCompaniesMock.mockResolvedValue([
      { company_id: DEFAULT_COMPANY_ID, role: 'viewer', companies: { id: DEFAULT_COMPANY_ID, name: 'Viewed AB', archived_at: null } },
      { company_id: OTHER_COMPANY_ID, role: 'invoicer', companies: { id: OTHER_COMPANY_ID, name: 'Invoiced AB', archived_at: null } },
    ])
    const rangeMock = vi.fn().mockResolvedValue({ data: [], error: null })
    const supabase = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({ in: vi.fn(() => ({ order: vi.fn(() => ({ range: rangeMock })) })) })),
      })),
    }

    // Every membership is a company the person may name: candidates keep the invoicing one.
    await expect(listAccessibleCompanies(supabase as never, 'user-1')).resolves.toHaveLength(2)
    await expect(
      listAccessibleCompanies(supabase as never, 'user-1', null, { roleScope: 'invoices:read' })
    ).resolves.toHaveLength(2)
    const pendingReach = [{ company_id: DEFAULT_COMPANY_ID, name: 'Viewed AB' }]
    await expect(
      listAccessibleCompanies(supabase as never, 'user-1', null, { roleScope: 'pending_operations:read' })
    ).resolves.toEqual(pendingReach)
    await expect(listPendingOperationCompanies(supabase as never, 'user-1')).resolves.toEqual(pendingReach)
  })
})

describe('per-key company allowlist', () => {
  it('isCompanyAllowed: null allows everything, a list allows only its members (case-insensitive)', () => {
    expect(isCompanyAllowed(null, OTHER_COMPANY_ID)).toBe(true)
    expect(isCompanyAllowed(undefined, OTHER_COMPANY_ID)).toBe(true)
    expect(isCompanyAllowed([DEFAULT_COMPANY_ID], OTHER_COMPANY_ID)).toBe(false)
    expect(isCompanyAllowed([DEFAULT_COMPANY_ID], DEFAULT_COMPANY_ID.toUpperCase())).toBe(true)
  })

  it('resolveMcpCompanyContext refuses a company outside the allowlist before any membership query', async () => {
    const { client, chain } = membershipClient({
      data: { company_id: OTHER_COMPANY_ID, role: 'owner' },
      error: null,
    })
    await expect(
      resolveMcpCompanyContext({
        supabase: client as never,
        userId: 'user-1',
        defaultCompanyId: DEFAULT_COMPANY_ID,
        requestedCompanyId: OTHER_COMPANY_ID,
        allowedCompanyIds: [DEFAULT_COMPANY_ID],
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Company not reachable with this key' })
    expect(chain.maybeSingle).not.toHaveBeenCalled()

    // The default company is checked the same way: a key whose stored default
    // fell outside its allowlist must not silently route there.
    await expect(
      resolveMcpCompanyContext({
        supabase: client as never,
        userId: 'user-1',
        defaultCompanyId: OTHER_COMPANY_ID,
        allowedCompanyIds: [DEFAULT_COMPANY_ID],
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(chain.maybeSingle).not.toHaveBeenCalled()
  })

  it('resolveMcpCompanyContext resolves an allowed company through the membership query as before', async () => {
    const { client, chain } = membershipClient({
      data: { company_id: OTHER_COMPANY_ID, role: 'admin', companies: { archived_at: null, name: 'Other AB' } },
      error: null,
    })
    const context = await resolveMcpCompanyContext({
      supabase: client as never,
      userId: 'user-1',
      defaultCompanyId: DEFAULT_COMPANY_ID,
      requestedCompanyId: OTHER_COMPANY_ID,
      allowedCompanyIds: [OTHER_COMPANY_ID.toUpperCase()],
    })
    expect(context.companyId).toBe(OTHER_COMPANY_ID)
    expect(chain.maybeSingle).toHaveBeenCalledTimes(1)
  })

  it('resolveMcpCompanyScope passes the allowlist to the lib resolver as restrictTo, and nothing otherwise', async () => {
    resolveCompanyScopeMock.mockResolvedValue({
      companies: [],
      truncated: false,
      remainingCompanyIds: [],
      unresolved: [],
      team: null,
    })
    await resolveMcpCompanyScope({
      supabase: {} as never,
      userId: 'user-1',
      scope: { companies: 'team' },
      allowedCompanyIds: [OTHER_COMPANY_ID],
    })
    expect(resolveCompanyScopeMock).toHaveBeenLastCalledWith({}, 'user-1', {
      companies: 'team',
      restrictTo: [OTHER_COMPANY_ID],
    })

    await resolveMcpCompanyScope({
      supabase: {} as never,
      userId: 'user-1',
      scope: { companies: 'all' },
      allowedCompanyIds: null,
    })
    expect(resolveCompanyScopeMock).toHaveBeenLastCalledWith({}, 'user-1', { companies: 'all' })
  })

  it('listAccessibleCompanies keeps only allowlisted memberships', async () => {
    getUserCompaniesMock.mockResolvedValue([
      { company_id: DEFAULT_COMPANY_ID, companies: { id: DEFAULT_COMPANY_ID, name: 'Default AB', archived_at: null } },
      { company_id: OTHER_COMPANY_ID, companies: { id: OTHER_COMPANY_ID, name: 'Other AB', archived_at: null } },
    ])
    const rangeMock = vi.fn().mockResolvedValue({ data: [], error: null })
    const supabase = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({ in: vi.fn(() => ({ order: vi.fn(() => ({ range: rangeMock })) })) })),
      })),
    }
    await expect(
      listAccessibleCompanies(supabase as never, 'user-1', [OTHER_COMPANY_ID])
    ).resolves.toEqual([{ company_id: OTHER_COMPANY_ID, name: 'Other AB' }])
    await expect(listAccessibleCompanies(supabase as never, 'user-1', null)).resolves.toHaveLength(2)
  })

  it('effectiveCompanyRestriction: the pin alone, else the allowlist, else null', () => {
    expect(effectiveCompanyRestriction(undefined)).toBeNull()
    expect(effectiveCompanyRestriction({})).toBeNull()
    expect(effectiveCompanyRestriction({ allowedCompanyIds: [OTHER_COMPANY_ID] })).toEqual([OTHER_COMPANY_ID])
    expect(
      effectiveCompanyRestriction({ allowedCompanyIds: [OTHER_COMPANY_ID, DEFAULT_COMPANY_ID], pinnedCompanyId: DEFAULT_COMPANY_ID })
    ).toEqual([DEFAULT_COMPANY_ID])
  })
})

describe('pinned connection helpers', () => {
  const endpoint = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'

  it('parseCompanyPin reads ?company, normalises case, and flags a malformed value', () => {
    expect(parseCompanyPin(new Request(endpoint))).toEqual({ pin: null, malformed: false })
    expect(parseCompanyPin(new Request(`${endpoint}?company=${OTHER_COMPANY_ID.toUpperCase()}`))).toEqual({
      pin: OTHER_COMPANY_ID,
      malformed: false,
    })
    expect(parseCompanyPin(new Request(`${endpoint}?tool_namespace=accounted&company=acme`))).toEqual({
      pin: null,
      malformed: true,
    })
    expect(parseCompanyPin(new Request(`${endpoint}?company=`))).toEqual({ pin: null, malformed: true })
  })

  it('projectToolInputSchema adds no company_id under a pin', () => {
    const tool = { name: 'gnubok_list_invoices', inputSchema: { type: 'object', properties: { status: { type: 'string' } } } }
    const free = projectToolInputSchema(tool)
    expect((free.properties as Record<string, unknown>).company_id).toBeDefined()
    const pinned = projectToolInputSchema(tool, { omitCompanyId: true })
    expect(pinned).toBe(tool.inputSchema)
    expect((pinned.properties as Record<string, unknown>).company_id).toBeUndefined()
  })
})
