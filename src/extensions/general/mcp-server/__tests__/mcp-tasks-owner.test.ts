/**
 * tasks/get and tasks/cancel answer only the connection that created the
 * task: the same key, and under a pin or an allowlist only a task of a
 * company the connection reaches. Any other task, one the same person
 * started from another connection included, answers as an unknown id: a
 * task's result is whatever the tool returned for its company.
 *
 * The mcp_tasks double applies every eq and in filter a read or an update
 * sends, and an update changes the rows it matches, so a filter left out
 * shows as another connection's task read or cancelled.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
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

function task(id: string, companyId: string, apiKeyId: string, status: 'working' | 'completed'): Row {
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
    // A minute in: neither expired nor abandoned.
    created_at: new Date(Date.now() - 60_000).toISOString(),
  }
}

/** mcp_tasks answering from rows: eq and in narrow, single answers one, update changes what matched. */
function tasksTable(rows: Row[]): TableMockResolver {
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
      return matched[0] ? { data: matched[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    }
    return { data: matched, error: null }
  }
}

function serviceClientWith(rows: Row[]) {
  const db = createRowsMockSupabase({
    company_members: [HOME, SECOND].map((companyId) => ({
      id: `m-${companyId}`,
      user_id: USER_ID,
      company_id: companyId,
      role: 'owner',
      companies: { id: companyId, name: companyId === HOME ? 'Hem AB' : 'Andra AB', archived_at: null, company_settings: null },
    })),
  })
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
})
