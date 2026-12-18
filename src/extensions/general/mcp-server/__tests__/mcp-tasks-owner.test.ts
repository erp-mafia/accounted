/**
 * tasks/get and tasks/cancel answer only the connection that created the
 * task, while it still reaches the task's company: the same key, under a pin
 * or an allowlist only a task of a company the connection reaches, and only
 * while the person is a live member there (not removed, the company not
 * archived, the seat not paused by the multi-user gate) whose role may use
 * the task's tool, as a call to that company would need. A task past its
 * expires_at is gone even before the sweep deletes it. Any other task, one
 * the same person started from another connection included, answers as an
 * unknown id: a task's result is whatever the tool returned for its company.
 *
 * The mcp_tasks double applies every eq, in and gt filter a read or an update
 * sends, and an update changes the rows it matches, so a filter left out
 * shows as another connection's task read or cancelled. The company_members
 * double applies the archived filter on the embedded company, as PostgREST
 * does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { getMultiUserState } from '@/lib/entitlements/multi-user'
import { createRowsMockSupabase, type TableMockResolver } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  key: { apiKeyId: 'key-own', allowedCompanyIds: null as string[] | null },
  serviceClient: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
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
      companyId: HOME,
      scopes: [...actual.ALL_SCOPES],
      apiKeyId: mocks.key.apiKeyId,
      apiKeyName: 'Test key',
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: mocks.key.allowedCompanyIds,
    })),
    createServiceClientNoCookies: vi.fn(() => mocks.serviceClient),
  }
})

import { handleMcpRequest } from '../server'

const USER_ID = 'user-1'
const HOME = '11111111-1111-4111-8111-111111111111'
const SECOND = '22222222-2222-4222-8222-222222222222'
const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'

const TASK = {
  ownHome: 'b0000000-0000-4000-8000-000000000001',
  ownSecond: 'b0000000-0000-4000-8000-000000000002',
  otherKeyHome: 'b0000000-0000-4000-8000-000000000003',
  unknown: 'b0000000-0000-4000-8000-0000000000ff',
}

type Row = Record<string, unknown>

function task(
  id: string,
  companyId: string,
  apiKeyId: string,
  status: 'working' | 'completed',
  options: { expiresInMs?: number } = {},
): Row {
  return {
    id,
    company_id: companyId,
    user_id: USER_ID,
    api_key_id: apiKeyId,
    tool_name: 'gnubok_audit_package',
    status,
    status_message: null,
    result: status === 'completed' ? { resultType: 'complete', content: [{ type: 'text', text: `export of ${companyId}` }] } : null,
    error: null,
    poll_interval_ms: 2000,
    ttl_ms: 3600000,
    // A minute in: neither expired nor abandoned, unless the case says so.
    created_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + (options.expiresInMs ?? 59 * 60_000)).toISOString(),
  }
}

/** mcp_tasks answering from rows: eq, in and gt narrow, single and maybeSingle answer one, update changes what matched. */
function tasksTable(rows: Row[]): TableMockResolver {
  return (chain) => {
    const matched = rows.filter((row) =>
      chain.every(({ method, args }) => {
        const [column, value] = args as [string, unknown]
        if (method === 'eq') return row[column] === value
        if (method === 'in') return (value as unknown[]).includes(row[column])
        if (method === 'gt') return String(row[column]) > String(value)
        return true
      }),
    )
    const update = chain.find(({ method }) => method === 'update')
    if (update) {
      for (const row of matched) Object.assign(row, update.args[0] as Row)
      return { data: matched, error: null }
    }
    if (chain.some(({ method }) => method === 'single' || method === 'maybeSingle')) {
      if (matched[0]) return { data: matched[0], error: null }
      // .single() answers no row as an error; .maybeSingle() as null.
      return chain.some(({ method }) => method === 'single') ? { data: null, error: { code: 'PGRST116', message: 'no rows' } } : { data: null, error: null }
    }
    return { data: matched, error: null }
  }
}

/** How the person's membership in a company differs from a live owner's; a company left out has none. */
type Membership = { role?: string; archivedAt?: string }

/** company_members as PostgREST answers it: eq on columns, the archived filter on the embedded company. */
function membersTable(memberships: Record<string, Membership>): TableMockResolver {
  const rows: Row[] = Object.entries(memberships).map(([companyId, stated]) => ({
    id: `m-${companyId}`,
    user_id: USER_ID,
    company_id: companyId,
    role: stated.role ?? 'owner',
    companies: {
      id: companyId,
      name: companyId === HOME ? 'Hem AB' : 'Andra AB',
      archived_at: stated.archivedAt ?? null,
      company_settings: null,
    },
  }))
  return (chain) => {
    let out = rows.filter((row) =>
      chain.every(({ method, args }) => {
        const [column, value] = args as [string, unknown]
        if (method === 'eq') return row[column] === value
        if (method === 'is' && column === 'companies.archived_at') return ((row.companies as Row).archived_at ?? null) === value
        return true
      }),
    )
    const range = chain.find(({ method }) => method === 'range')
    if (range) out = out.slice(Number(range.args[0]), Number(range.args[1]) + 1)
    if (chain.some(({ method }) => method === 'single' || method === 'maybeSingle')) return { data: out[0] ?? null, error: null }
    return { data: out, error: null }
  }
}

function serviceClientWith(rows: Row[], memberships: Record<string, Membership> = { [HOME]: {}, [SECOND]: {} }) {
  const db = createRowsMockSupabase({})
  db.setTable('company_members', membersTable(memberships))
  db.setTable('mcp_tasks', tasksTable(rows))
  mocks.serviceClient = db.supabase
}

async function call(method: string, taskId: string, options: { pin?: string } = {}) {
  const url = new URL(ENDPOINT)
  if (options.pin) url.searchParams.set('company', options.pin)
  const response = await handleMcpRequest(
    new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { taskId } }),
    }),
  )
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

const notFound = (taskId: string) => ({ code: -32602, message: `Task not found: "${taskId}"` })

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.key = { apiKeyId: 'key-own', allowedCompanyIds: null }
  vi.mocked(getMultiUserState).mockResolvedValue({ state: 'entitled', graceEndsAt: null })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('tasks/get answers only the connection that created the task', () => {
  it('answers its own task, and another connection of the same person gets it as an unknown id', async () => {
    serviceClientWith([task(TASK.ownHome, HOME, 'key-own', 'completed'), task(TASK.otherKeyHome, HOME, 'key-other', 'completed')])

    const own = await call('tasks/get', TASK.ownHome)
    expect(own.error).toBeUndefined()
    expect(own.result).toMatchObject({ taskId: TASK.ownHome, status: 'completed', result: { content: [{ text: `export of ${HOME}` }] } })

    const other = await call('tasks/get', TASK.otherKeyHome)
    expect(other.result).toBeUndefined()
    expect(other.error).toEqual(notFound(TASK.otherKeyHome))
    expect((await call('tasks/get', TASK.unknown)).error).toEqual(notFound(TASK.unknown))
  })

  it('a membership that cannot be read answers an internal error to poll again, not an unknown task', async () => {
    serviceClientWith([task(TASK.ownHome, HOME, 'key-own', 'completed')])
    const db = createRowsMockSupabase({})
    db.setTable('company_members', () => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }))
    db.setTable('mcp_tasks', tasksTable([task(TASK.ownHome, HOME, 'key-own', 'completed')]))
    mocks.serviceClient = db.supabase
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const answer = await call('tasks/get', TASK.ownHome)

    expect(answer.result).toBeUndefined()
    expect(answer.error?.code).toBe(-32603)
  })

  it("a pinned connection reads only the pinned company's tasks, its own key's included", async () => {
    serviceClientWith([task(TASK.ownHome, HOME, 'key-own', 'completed'), task(TASK.ownSecond, SECOND, 'key-own', 'completed')])

    expect((await call('tasks/get', TASK.ownHome, { pin: HOME })).result).toMatchObject({ taskId: TASK.ownHome, status: 'completed' })
    const elsewhere = await call('tasks/get', TASK.ownSecond, { pin: HOME })
    expect(elsewhere.result).toBeUndefined()
    expect(elsewhere.error).toEqual(notFound(TASK.ownSecond))
  })

  it('a key allowed one company reads only its tasks there', async () => {
    mocks.key = { apiKeyId: 'key-own', allowedCompanyIds: [HOME] }
    serviceClientWith([task(TASK.ownHome, HOME, 'key-own', 'completed'), task(TASK.ownSecond, SECOND, 'key-own', 'completed')])

    expect((await call('tasks/get', TASK.ownHome)).result).toMatchObject({ taskId: TASK.ownHome, status: 'completed' })
    expect((await call('tasks/get', TASK.ownSecond)).error).toEqual(notFound(TASK.ownSecond))
  })
})

/**
 * The person's own task in SECOND, which the connection reaches by its key:
 * without a restriction, and with an allowlist that still names SECOND.
 */
const REACHES_SECOND: Array<[string, string[] | null]> = [
  ['a key that reaches every membership', null],
  ['a key whose allowlist still names the company', [HOME, SECOND]],
]

/** How the person may have lost the task's company since the task started. */
const LOST_SECOND: Array<[string, Record<string, Membership>, boolean]> = [
  ['the person was removed from the company', { [HOME]: {} }, false],
  ['the company was archived', { [HOME]: {}, [SECOND]: { archivedAt: '2026-12-01T10:00:00.000Z' } }, false],
  ['the seat gate pauses the person there', { [HOME]: {}, [SECOND]: { role: 'member' } }, true],
  // The task's tool (gnubok_audit_package) needs reports:read, outside the invoicing-only role's scopes.
  ['the person now holds a role whose scopes leave out the task tool', { [HOME]: {}, [SECOND]: { role: 'invoicer' } }, false],
]

describe('tasks/get answers a task in a company the person no longer reaches as an unknown id', () => {
  describe.each(REACHES_SECOND)('with %s', (_key, allowedCompanyIds) => {
    it.each(LOST_SECOND)('when %s', async (_lost, memberships, paused) => {
      mocks.key = { apiKeyId: 'key-own', allowedCompanyIds }
      if (paused) {
        vi.stubEnv('MULTI_USER_SEAT_GATE', 'true')
        vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
        vi.mocked(getMultiUserState).mockImplementation(async (_supabase, companyId) => ({
          state: companyId === SECOND ? 'frozen' : 'entitled',
          graceEndsAt: null,
        }))
      }
      serviceClientWith([task(TASK.ownSecond, SECOND, 'key-own', 'completed')], memberships)

      const lost = await call('tasks/get', TASK.ownSecond)
      expect(lost.result).toBeUndefined()
      expect(lost.error).toEqual(notFound(TASK.ownSecond))
    })

    it.each(['owner', 'viewer'])('still answers it to a live member whose role uses the task tool (%s)', async (role) => {
      mocks.key = { apiKeyId: 'key-own', allowedCompanyIds }
      serviceClientWith([task(TASK.ownSecond, SECOND, 'key-own', 'completed')], { [HOME]: {}, [SECOND]: { role } })

      expect((await call('tasks/get', TASK.ownSecond)).result).toMatchObject({
        taskId: TASK.ownSecond,
        status: 'completed',
        result: { content: [{ text: `export of ${SECOND}` }] },
      })
    })
  })

  it('answers an expired task as an unknown id before the sweep has deleted it', async () => {
    serviceClientWith([
      task(TASK.ownHome, HOME, 'key-own', 'completed', { expiresInMs: -1_000 }),
      task(TASK.ownSecond, SECOND, 'key-own', 'completed'),
    ])

    const expired = await call('tasks/get', TASK.ownHome)
    expect(expired.result).toBeUndefined()
    expect(expired.error).toEqual(notFound(TASK.ownHome))
    expect((await call('tasks/get', TASK.ownSecond)).result).toMatchObject({ taskId: TASK.ownSecond, status: 'completed' })
  })
})

describe('tasks/cancel cancels only the connection that created the task', () => {
  it("leaves another connection's task working, answered as an unknown id is, and cancels its own", async () => {
    const rows = [task(TASK.ownHome, HOME, 'key-own', 'working'), task(TASK.otherKeyHome, HOME, 'key-other', 'working')]
    serviceClientWith(rows)

    const unknown = await call('tasks/cancel', TASK.unknown)
    const other = await call('tasks/cancel', TASK.otherKeyHome)
    expect(other).toEqual(unknown)
    expect(rows[1].status).toBe('working')

    await call('tasks/cancel', TASK.ownHome)
    expect(rows[0].status).toBe('cancelled')
  })

  it("a pinned connection leaves its own key's task in another company working", async () => {
    const rows = [task(TASK.ownHome, HOME, 'key-own', 'working'), task(TASK.ownSecond, SECOND, 'key-own', 'working')]
    serviceClientWith(rows)

    await call('tasks/cancel', TASK.ownSecond, { pin: HOME })
    expect(rows[1].status).toBe('working')
    await call('tasks/cancel', TASK.ownHome, { pin: HOME })
    expect(rows[0].status).toBe('cancelled')
  })

  it.each(LOST_SECOND)('leaves its own task working, answered as an unknown id is, when %s', async (_lost, memberships, paused) => {
    if (paused) {
      vi.stubEnv('MULTI_USER_SEAT_GATE', 'true')
      vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
      vi.mocked(getMultiUserState).mockImplementation(async (_supabase, companyId) => ({
        state: companyId === SECOND ? 'frozen' : 'entitled',
        graceEndsAt: null,
      }))
    }
    const rows = [task(TASK.ownSecond, SECOND, 'key-own', 'working')]
    serviceClientWith(rows, memberships)

    const unknown = await call('tasks/cancel', TASK.unknown)
    const lost = await call('tasks/cancel', TASK.ownSecond)
    expect(lost).toEqual(unknown)
    expect(rows[0].status).toBe('working')
  })

  it('leaves an expired task as it is, answered as an unknown id is', async () => {
    const rows = [task(TASK.ownHome, HOME, 'key-own', 'working', { expiresInMs: -1_000 })]
    serviceClientWith(rows)

    const unknown = await call('tasks/cancel', TASK.unknown)
    const expired = await call('tasks/cancel', TASK.ownHome)
    expect(expired).toEqual(unknown)
    expect(rows[0].status).toBe('working')
  })
})
