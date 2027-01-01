/**
 * An operation id the caller names without a company routes the call to the
 * operation's company only when the caller reaches that company's pending
 * operations: the key's allowlist, a live membership (not archived, not
 * paused by the seat gate) and a role that reads pending operations
 * (listPendingOperationCompanies). An operation anywhere else is answered
 * exactly as an unknown id: same code, message and details on every door
 * that takes an operation id (approve by operation_id and operation_ids,
 * the approval view's doors, reject, withdraw), so the answer never tells
 * whether the id exists in a company the caller does not reach. Nothing out
 * of reach is committed or changed.
 *
 * One exception, for an operation this very connection staged: it goes to its
 * company whatever the person's role there, so the role gate of that company
 * explains why approving or withdrawing it is refused (the rest of the reach
 * still holds). And a membership read that fails while routing answers a
 * retryable TRANSIENT_ERROR, never "not found".
 *
 * The double answers from rows and applies every filter a read sends,
 * company_members' archived filter on the embedded company included, so a
 * read the routing leaves unfiltered finds the operation wherever it lives,
 * as the service role would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { getMultiUserState } from '@/lib/entitlements/multi-user'
import { createRowsMockSupabase, type TableMockResolver } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  commit: vi.fn(),
  serviceClient: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/pending-operations/commit', () => ({
  commitPendingOperation: (...args: unknown[]) => mocks.commit(...args),
}))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: vi.fn(async () => ({
      userId: USER_ID,
      companyId: COMPANY.home,
      scopes: ['companies:read', 'pending_operations:read', 'pending_operations:approve'],
      apiKeyId: KEY,
      apiKeyName: 'MCP-klient (OAuth)',
      // A connection Claude's sign-in minted: it has the approval view's door.
      client: 'claude',
      mode: 'live',
      unattendedCommitLimit: null,
      // Every company below but OUTSIDE, the one this key was not given.
      allowedCompanyIds: [COMPANY.home, COMPANY.second, COMPANY.invoicing, COMPANY.stranger, COMPANY.archived, COMPANY.paused],
    })),
    createServiceClientNoCookies: vi.fn(() => mocks.serviceClient),
  }
})

import { handleMcpRequest } from '../server'
import { mintViewApprovalToken } from '../view-approval'

const USER_ID = 'user-1'
const KEY = 'key-1'
const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'

const COMPANY = {
  /** The key's default company: the person owns it. */
  home: '11111111-1111-4111-8111-111111111111',
  /** Another company the person reaches (admin): the routing still goes there. */
  second: '22222222-2222-4222-8222-222222222222',
  /** The person holds the invoicing-only role here: no pending_operations scope. */
  invoicing: '33333333-3333-4333-8333-333333333333',
  /** The person is not a member (left, or never was); the key still names it. */
  stranger: '44444444-4444-4444-8444-444444444444',
  /** The person owns it, but the key was not given it. */
  outside: '55555555-5555-4555-8555-555555555555',
  /** The person owned it; it is archived. */
  archived: '66666666-6666-4666-8666-666666666666',
  /** The person is a member; the multi-user seat gate pauses them there. */
  paused: '77777777-7777-4777-8777-777777777777',
}

const OP = {
  second: 'a0000000-0000-4000-8000-000000000002',
  invoicing: 'a0000000-0000-4000-8000-000000000003',
  stranger: 'a0000000-0000-4000-8000-000000000004',
  outside: 'a0000000-0000-4000-8000-000000000005',
  archived: 'a0000000-0000-4000-8000-000000000006',
  paused: 'a0000000-0000-4000-8000-000000000007',
  /** No operation has this id anywhere. */
  unknown: 'a0000000-0000-4000-8000-0000000000ff',
}

type Row = Record<string, unknown>

const MEMBERSHIPS: Array<{ companyId: string; role: string; name: string; archivedAt?: string }> = [
  { companyId: COMPANY.home, role: 'owner', name: 'Hem AB' },
  { companyId: COMPANY.second, role: 'admin', name: 'Andra AB' },
  { companyId: COMPANY.invoicing, role: 'invoicer', name: 'Fakturabolaget AB' },
  { companyId: COMPANY.outside, role: 'owner', name: 'Utanför AB' },
  { companyId: COMPANY.archived, role: 'owner', name: 'Arkiverat AB', archivedAt: '2026-11-30T12:00:00.000Z' },
  { companyId: COMPANY.paused, role: 'member', name: 'Pausat AB' },
]

function membershipRows(): Row[] {
  return MEMBERSHIPS.map((membership, index) => ({
    id: `m-${index}`,
    user_id: USER_ID,
    company_id: membership.companyId,
    role: membership.role,
    companies: {
      id: membership.companyId,
      name: membership.name,
      archived_at: membership.archivedAt ?? null,
      company_settings: { company_name: membership.name },
    },
  }))
}

/**
 * company_members as PostgREST answers it: eq on columns, the archived filter
 * on the embedded company. `failFor`: the one-company membership read of that
 * company fails, as a statement timeout would.
 */
function membersTable(rows: Row[], failFor?: string): TableMockResolver {
  return (chain) => {
    if (failFor && chain.some(({ method, args }) => method === 'eq' && args[0] === 'company_id' && args[1] === failFor)) {
      return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    }
    let out = rows.filter((row) =>
      chain.every(({ method, args }) => {
        const [column, value] = args as [string, unknown]
        if (method === 'eq') return row[column] === value
        if (method === 'is' && column === 'companies.archived_at') {
          return ((row.companies as Row).archived_at ?? null) === value
        }
        return true
      }),
    )
    const range = chain.find(({ method }) => method === 'range')
    if (range) out = out.slice(Number(range.args[0]), Number(range.args[1]) + 1)
    if (chain.some(({ method }) => method === 'single' || method === 'maybeSingle')) {
      return { data: out[0] ?? null, error: null }
    }
    return { data: out, error: null }
  }
}

/** Who staged a proposal: pending_operations.actor_id (the credential) and user_id (the person it acts for). */
type Stager = { user_id: string; actor_id: string }

/** Another person's connection: what the caller holds no claim to. */
const STAGED_ELSEWHERE: Stager = { user_id: 'user-2', actor_id: 'key-other' }
/** This very connection. */
const STAGED_HERE: Stager = { user_id: USER_ID, actor_id: KEY }

/** One pending low-risk proposal per company, all staged by `stager`, so only the company decides. */
function operationRows(stager: Stager): Row[] {
  return (Object.keys(OP) as Array<keyof typeof OP>)
    .filter((name) => name !== 'unknown')
    .map((name) => ({
      id: OP[name],
      company_id: COMPANY[name as keyof typeof COMPANY],
      status: 'pending',
      operation_type: 'categorize_transaction',
      risk_level: 'low',
      title: `Förslag i ${name}`,
      params: {},
      result_data: null,
      actor_type: 'api_key',
      ...stager,
      created_at: '2026-12-01T10:00:00.000000+00:00',
    }))
}

/** pending_operations answering from rows: eq and in narrow, an update changes the rows it matches and answers them. */
function pendingTable(rows: Row[]): TableMockResolver {
  return (chain) => {
    const matched = rows.filter((row) =>
      chain.every(({ method, args }) => {
        const [column, value] = args as [string, unknown]
        if (method === 'eq') return row[column] === value
        if (method === 'in') return (value as unknown[]).includes(row[column])
        return true
      }),
    )
    const update = chain.find(({ method }) => method === 'update')
    if (update) {
      for (const row of matched) Object.assign(row, update.args[0] as Row)
      return { data: matched, error: null }
    }
    if (chain.some(({ method }) => method === 'single' || method === 'maybeSingle')) {
      return { data: matched[0] ?? null, error: null }
    }
    return { data: matched, error: null, count: matched.length }
  }
}

let pending: Row[] = []

function books(options: { stager?: Stager; failMembershipOf?: string } = {}) {
  pending = operationRows(options.stager ?? STAGED_ELSEWHERE)
  const db = createRowsMockSupabase({
    company_settings: MEMBERSHIPS.map((m) => ({ company_id: m.companyId, company_name: m.name })),
  })
  db.setTable('company_members', membersTable(membershipRows(), options.failMembershipOf))
  db.setTable('pending_operations', pendingTable(pending))
  mocks.serviceClient = db.supabase
  return db
}

async function call(name: string, args: Record<string, unknown>) {
  const response = await handleMcpRequest(
    new Request(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  )
  const json = (await response.json()) as {
    result?: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown }
    error?: unknown
  }
  return json
}

/** The answer with the id the caller sent written as <id>, so two ids can be compared as answers. */
async function answerFor(door: Door, operationId: string) {
  const json = await call(door.tool, door.args(operationId))
  return JSON.parse(JSON.stringify(json).split(operationId).join('<id>')) as typeof json
}

type Door = { name: string; tool: string; args: (operationId: string) => Record<string, unknown> }

/** A click with a token minted for the company an id out of reach is answered in: the key's default. */
const viewArgs = (id: string, companyId = COMPANY.home) => ({
  operation_id: id,
  view_token: mintViewApprovalToken({ apiKeyId: KEY, userId: USER_ID, companyId, operationId: id }),
})

const DOORS: Door[] = [
  { name: 'approve by operation_id', tool: 'gnubok_approve_pending_operation', args: (id) => ({ operation_id: id }) },
  { name: 'approve by operation_ids', tool: 'gnubok_approve_pending_operation', args: (id) => ({ operation_ids: [id] }) },
  {
    name: "the approval view's door",
    tool: 'gnubok_approve_from_view',
    args: (id) => viewArgs(id),
  },
  { name: "the approval view's door for a no", tool: 'gnubok_reject_from_view', args: (id) => viewArgs(id) },
  { name: 'reject', tool: 'gnubok_reject_pending_operation', args: (id) => ({ operation_id: id }) },
  { name: 'withdraw', tool: 'gnubok_withdraw_pending_operation', args: (id) => ({ operation_id: id }) },
]

const OUT_OF_REACH: Array<[string, string]> = [
  ['a company where the person holds the invoicing-only role', OP.invoicing],
  ['a company the person is not a member of', OP.stranger],
  ['a company outside the key allowlist', OP.outside],
  ['an archived company', OP.archived],
  ['a company the seat gate pauses for the person', OP.paused],
]

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
  vi.stubEnv('MULTI_USER_SEAT_GATE', 'true')
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
  vi.mocked(getMultiUserState).mockImplementation(async (_supabase, companyId) => ({
    state: companyId === COMPANY.paused ? 'frozen' : 'entitled',
    graceEndsAt: null,
  }))
  mocks.commit.mockResolvedValue({ status: 'committed', data: {}, operation_status: 'committed' })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

/** An answer as the default company's "not found": nothing of the other companies, nothing done. */
function expectUnknownAnswer(answer: Awaited<ReturnType<typeof answerFor>>, operationId: string) {
  const text = answer.result?.content[0].text ?? ''
  // A refusal for the default company, not a success that happens to match.
  expect(text).toContain('NOT_FOUND')
  for (const name of MEMBERSHIPS.filter((m) => m.companyId !== COMPANY.home).map((m) => m.name)) {
    expect(text).not.toContain(name)
  }
  expect(mocks.commit).not.toHaveBeenCalled()
  expect(pending.find((row) => row.id === operationId)?.status).toBe('pending')
}

describe.each(DOORS)('$name: an operation out of reach answers as an unknown id', (door) => {
  it.each(OUT_OF_REACH)('in %s', async (_where, operationId) => {
    books()
    const unknown = await answerFor(door, OP.unknown)
    const outOfReach = await answerFor(door, operationId)

    expect(outOfReach).toEqual(unknown)
    expectUnknownAnswer(outOfReach, operationId)
  })
})

describe.each(DOORS)('$name: an operation this connection staged itself', (door) => {
  it("in a company where the person holds the invoicing-only role, answers that company's role refusal", async () => {
    books({ stager: STAGED_HERE })
    const unknown = await answerFor(door, OP.unknown)
    const own = await answerFor(door, OP.invoicing)

    expect(own).not.toEqual(unknown)
    expect(own.result?.isError).toBe(true)
    const refusal = JSON.parse(own.result?.content[0].text ?? '{}') as { error?: { code?: string; message_en?: string } }
    expect(refusal.error?.code).toBe('FORBIDDEN')
    expect(refusal.error?.message_en).toMatch(/Invoicing role/)
    expect(mocks.commit).not.toHaveBeenCalled()
    expect(pending.find((row) => row.id === OP.invoicing)?.status).toBe('pending')
  })

  it.each(OUT_OF_REACH.filter(([, operationId]) => operationId !== OP.invoicing))(
    'in %s, still answers as an unknown id',
    async (_where, operationId) => {
      books({ stager: STAGED_HERE })
      const unknown = await answerFor(door, OP.unknown)
      const outOfReach = await answerFor(door, operationId)

      expect(outOfReach).toEqual(unknown)
      expectUnknownAnswer(outOfReach, operationId)
    },
  )
})

describe('a membership read that fails while routing', () => {
  it.each(DOORS)('$name answers a retryable TRANSIENT_ERROR, not "not found", and changes nothing', async (door) => {
    books({ failMembershipOf: COMPANY.second })
    const json = await call(door.tool, door.args(OP.second))

    expect(json.result?.isError).toBe(true)
    const refusal = JSON.parse(json.result?.content[0].text ?? '{}') as { error?: { code?: string; retryable?: boolean } }
    expect(refusal.error).toMatchObject({ code: 'TRANSIENT_ERROR', retryable: true })
    expect(mocks.commit).not.toHaveBeenCalled()
    expect(pending.find((row) => row.id === OP.second)?.status).toBe('pending')
  })
})

describe('an operation in a company the caller reaches still routes there', () => {
  it('approve commits it in its own company without company_id', async () => {
    books()
    const json = await call('gnubok_approve_pending_operation', { operation_id: OP.second })

    expect(json.result?.isError).not.toBe(true)
    expect(mocks.commit).toHaveBeenCalledTimes(1)
    expect(mocks.commit.mock.calls[0][2]).toBe(COMPANY.second)
  })

  it('reject rejects it in its own company without company_id', async () => {
    books()
    const json = await call('gnubok_reject_pending_operation', { operation_id: OP.second })

    expect(json.result?.isError).not.toBe(true)
    expect(pending.find((row) => row.id === OP.second)?.status).toBe('rejected')
  })

  it("the approval view's doors decide it in its own company, and take no token minted for another", async () => {
    books()
    for (const tool of ['gnubok_approve_from_view', 'gnubok_reject_from_view']) {
      const elsewhere = await call(tool, viewArgs(OP.second, COMPANY.home))
      expect(elsewhere.result?.content[0].text).toContain('VIEW_APPROVAL_UNAVAILABLE')
    }
    expect(mocks.commit).not.toHaveBeenCalled()
    expect(pending.find((row) => row.id === OP.second)?.status).toBe('pending')

    await call('gnubok_approve_from_view', viewArgs(OP.second, COMPANY.second))
    expect(mocks.commit).toHaveBeenCalledTimes(1)
    expect(mocks.commit.mock.calls[0][2]).toBe(COMPANY.second)
    await call('gnubok_reject_from_view', viewArgs(OP.second, COMPANY.second))
    expect(pending.find((row) => row.id === OP.second)?.status).toBe('rejected')
  })
})
