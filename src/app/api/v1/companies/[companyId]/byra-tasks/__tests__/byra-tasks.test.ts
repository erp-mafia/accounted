/**
 * The accounting firm's recurring tasks through the v1 door of the operation
 * registry (src/lib/operations/byra-tasks.ts, rules in lib/byra/tasks/write.ts):
 *   POST   /api/v1/companies/:companyId/byra-tasks                 (byra-tasks.create)
 *   PATCH  /api/v1/companies/:companyId/byra-tasks/:id             (byra-tasks.update)
 *   DELETE /api/v1/companies/:companyId/byra-tasks/:id             (byra-tasks.remove)
 *   POST   /api/v1/companies/:companyId/byra-tasks/:id/complete    (byra-tasks.complete)
 *
 * The company in the path is the client. The writes commit directly under
 * tasks:write, for a key whose user byra_task_clients_for clears for that
 * client, and record the key's user as who created or ticked.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { POST as createRoute } from '../route'
import { DELETE as removeRoute, PATCH as updateRoute } from '../[id]/route'
import { POST as completeRoute } from '../[id]/complete/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TEAM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RULE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const NEW_RULE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const KEY_USER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const COLLEAGUE = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
// A Thursday: the rule below falls due on it.
const THURSDAY = '2026-11-26'

const BASE = `https://x.test/api/v1/companies/${CLIENT}/byra-tasks`
const params = (id?: string) => ({
  params: Promise.resolve<Record<string, string>>(id ? { companyId: CLIENT, id } : { companyId: CLIENT }),
})

const RULE_ROW = {
  id: RULE,
  company_id: CLIENT,
  title: 'Leverantörsreskontra',
  note: null,
  cadence: 'weekly',
  weekday: 4,
  month_day: null,
  assignee_user_id: KEY_USER,
  starts_on: '2026-11-01',
  ended_on: null,
}

type Chain = Array<{ method: string; args: unknown[] }>

/** The client's tables: the wrapper's membership read, the task rule's clearance, the rule and its ticks. */
function makeClient(
  options: {
    cleared?: boolean
    rpcMissing?: boolean
    rule?: Record<string, unknown> | null
    tick?: Record<string, unknown> | null
    reschedule?: Array<{ data?: unknown; error?: { code: string; message: string } }>
  } = {},
) {
  const { cleared = true, rpcMissing = false } = options
  const rule = options.rule === undefined ? RULE_ROW : options.rule
  const client = createTableMockSupabase({
    company_members: (chain: Chain) =>
      chain.some((c) => c.method === 'maybeSingle')
        ? { data: { company_id: CLIENT, role: 'member' } }
        : { data: [{ company_id: CLIENT, role: 'member' }] },
    team_members: { data: { user_id: KEY_USER } },
    companies: { data: [{ id: CLIENT }] },
    'rpc:byra_task_clients_for': rpcMissing
      ? { error: { code: 'PGRST202', message: 'Could not find the function' } }
      : { data: cleared ? [{ team_id: TEAM, company_id: CLIENT }] : [] },
    'rpc:reschedule_byra_task_rule': options.reschedule ?? { data: NEW_RULE },
    byra_task_rules: (chain: Chain) => {
      const insert = chain.find((c) => c.method === 'insert')
      if (insert) return { data: (insert.args[0] as Array<Record<string, unknown>>).map((row) => ({ id: NEW_RULE, starts_on: '2026-11-29', ended_on: null, ...row })) }
      const update = chain.find((c) => c.method === 'update')
      if (update) return { data: rule ? { ...rule, ...(update.args[0] as object) } : null }
      const id = chain.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
      return { data: id === NEW_RULE ? { ...RULE_ROW, id: NEW_RULE, weekday: 2 } : rule }
    },
    byra_task_completions: (chain: Chain) =>
      chain.some((c) => c.method === 'insert')
        ? { data: { rule_id: RULE, occurrence_date: THURSDAY, done_by: KEY_USER, done_at: '2026-11-26T13:02:00Z' } }
        : { data: options.tick ?? null },
  })
  mockServiceClient.mockReturnValue(client.supabase)
  return client
}

function request(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

const wrote = (client: ReturnType<typeof makeClient>, table: string) =>
  client.calls.some((c) => c.table === table && ['insert', 'update', 'delete', 'upsert'].includes(c.method))

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: KEY_USER,
    companyId: CLIENT,
    apiKeyId: 'ak_1',
    apiKeyName: 'Byråns agent',
    scopes: ['companies:read', 'tasks:write'],
    mode: 'live',
  })
})

describe('POST /byra-tasks (byra-tasks.create)', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    makeClient()
    expect((await createRoute(request(BASE, 'POST', { title: 'X', cadence: 'weekly', weekday: 4 }), params())).status).toBe(401)
  })

  it('403 without tasks:write', async () => {
    mockValidate.mockResolvedValue({ userId: KEY_USER, companyId: CLIENT, apiKeyId: 'ak_1', scopes: ['companies:read', 'bookkeeping:write'], mode: 'live' })
    const client = makeClient()
    expect((await createRoute(request(BASE, 'POST', { title: 'X', cadence: 'weekly', weekday: 4 }), params())).status).toBe(403)
    expect(wrote(client, 'byra_task_rules')).toBe(false)
  })

  it('400 for a schedule without its day, or a field the task does not take', async () => {
    for (const body of [{ title: 'X', cadence: 'weekly' }, { title: 'X', cadence: 'monthly', weekday: 2, month_day: 3 }, { title: 'X', cadence: 'weekly', weekday: 4, company_ids: [CLIENT] }]) {
      const client = makeClient()
      const res = await createRoute(request(BASE, 'POST', body), params())
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
      expect(wrote(client, 'byra_task_rules')).toBe(false)
    }
  })

  it('403 FORBIDDEN when the company is not a client of a byrå the key user is in', async () => {
    const client = makeClient({ cleared: false })
    const res = await createRoute(request(BASE, 'POST', { title: 'X', cadence: 'weekly', weekday: 4 }), params())
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('FORBIDDEN')
    expect(client.findCall('rpc:byra_task_clients_for', 'rpc')).toEqual([{ p_user_id: KEY_USER, p_for_write: true }])
    // Asked for this client alone, so a user with more than a page of clients is still cleared.
    expect(client.findCall('rpc:byra_task_clients_for', 'eq')).toEqual(['company_id', CLIENT])
    expect(wrote(client, 'byra_task_rules')).toBe(false)
  })

  it('503 while the database has no access function yet', async () => {
    makeClient({ rpcMissing: true })
    const res = await createRoute(request(BASE, 'POST', { title: 'X', cadence: 'weekly', weekday: 4 }), params())
    expect(res.status).toBe(503)
    expect((await res.json()).error.code).toBe('TRANSIENT_ERROR')
  })

  it('creates the task for the client in the path, owned by the key user unless named, and records who created it', async () => {
    const client = makeClient()
    const res = await createRoute(request(BASE, 'POST', { title: ' Leverantörsreskontra ', cadence: 'weekly', weekday: 4 }), params())
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.rule).toMatchObject({ rule_id: NEW_RULE, company_id: CLIENT, title: 'Leverantörsreskontra', cadence: 'weekly', weekday: 4, owner_user_id: KEY_USER })
    expect(client.payloads('byra_task_rules', 'insert')).toEqual([
      [
        {
          team_id: TEAM,
          company_id: CLIENT,
          title: 'Leverantörsreskontra',
          note: null,
          cadence: 'weekly',
          weekday: 4,
          month_day: null,
          assignee_user_id: KEY_USER,
          created_by: KEY_USER,
        },
      ],
    ])
    // Not bookkeeping: nothing is staged for approval.
    expect(client.calls.some((c) => c.table === 'pending_operations')).toBe(false)
  })

  it('takes the client id in any case, and writes it as the database spells it', async () => {
    const client = makeClient()
    const upper = CLIENT.toUpperCase()
    const res = await createRoute(
      request(`https://x.test/api/v1/companies/${upper}/byra-tasks`, 'POST', { title: 'Moms', cadence: 'monthly', month_day: 12 }),
      { params: Promise.resolve<Record<string, string>>({ companyId: upper }) },
    )
    expect(res.status).toBe(201)
    expect((client.payloads('byra_task_rules', 'insert')[0] as Array<{ company_id: string }>)[0]!.company_id).toBe(CLIENT)
  })

  it('previews with ?dry_run=true and writes nothing', async () => {
    const client = makeClient()
    const res = await createRoute(request(`${BASE}?dry_run=true`, 'POST', { title: 'Lönespecar', cadence: 'monthly', month_day: 15, assignee_user_id: COLLEAGUE }), params())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(JSON.stringify(body.data)).toContain('Lönespecar')
    expect(wrote(client, 'byra_task_rules')).toBe(false)
  })
})

describe('PATCH /byra-tasks/:id (byra-tasks.update)', () => {
  it('404 for a rule that is not the client\'s, 400 for an id that is not one', async () => {
    makeClient({ rule: null })
    const res = await updateRoute(request(`${BASE}/${RULE}`, 'PATCH', { title: 'Ny' }), params(RULE))
    expect(res.status).toBe(404)
    makeClient()
    expect((await updateRoute(request(`${BASE}/nope`, 'PATCH', { title: 'Ny' }), params('nope'))).status).toBe(400)
  })

  it('reads the rule within the cleared client and changes the title in place', async () => {
    const client = makeClient()
    const res = await updateRoute(request(`${BASE}/${RULE}`, 'PATCH', { title: 'Reskontra' }), params(RULE))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ rule: { rule_id: RULE, title: 'Reskontra' }, replaced_rule_id: null })
    expect(client.findCalls('byra_task_rules', 'eq')).toEqual(expect.arrayContaining([['team_id', TEAM], ['company_id', CLIENT]]))
    expect(client.payloads('byra_task_rules', 'update')).toEqual([{ title: 'Reskontra' }])
  })

  it('a new schedule replaces the rule from today, naming the key user as who rescheduled', async () => {
    const client = makeClient()
    const res = await updateRoute(request(`${BASE}/${RULE}`, 'PATCH', { cadence: 'weekly', weekday: 2 }), params(RULE))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ rule: { rule_id: NEW_RULE, weekday: 2 }, replaced_rule_id: RULE })
    expect(client.findCall('rpc:reschedule_byra_task_rule', 'rpc')).toEqual([expect.objectContaining({ p_rule_id: RULE, p_weekday: 2, p_created_by: KEY_USER })])
  })

  it('a database before the creator argument takes the seven-argument call', async () => {
    const client = makeClient({
      reschedule: [{ error: { code: 'PGRST202', message: 'Could not find the function' } }, { data: NEW_RULE }],
    })
    const res = await updateRoute(request(`${BASE}/${RULE}`, 'PATCH', { cadence: 'weekly', weekday: 2 }), params(RULE))
    expect(res.status).toBe(200)
    const [named, plain] = client.findCalls('rpc:reschedule_byra_task_rule', 'rpc').map(([args]) => args as Record<string, unknown>)
    expect(named).toHaveProperty('p_created_by', KEY_USER)
    expect(plain).not.toHaveProperty('p_created_by')
    expect(plain).toMatchObject({ p_rule_id: RULE, p_weekday: 2 })
  })

  it('previews a new schedule with ?dry_run=true and writes nothing', async () => {
    const client = makeClient()
    const res = await updateRoute(request(`${BASE}/${RULE}?dry_run=true`, 'PATCH', { cadence: 'monthly', month_day: 5 }), params(RULE))
    expect(res.status).toBe(200)
    expect(JSON.stringify((await res.json()).data)).toContain('"replaces_rule":true')
    expect(client.calls.some((c) => c.table === 'rpc:reschedule_byra_task_rule')).toBe(false)
    expect(wrote(client, 'byra_task_rules')).toBe(false)
  })
})

describe('DELETE /byra-tasks/:id (byra-tasks.remove)', () => {
  it('404 for a rule that is not the client\'s', async () => {
    makeClient({ rule: null })
    expect((await removeRoute(request(`${BASE}/${RULE}`, 'DELETE'), params(RULE))).status).toBe(404)
  })

  it('ends the rule today, and a removed rule stays removed without a write', async () => {
    let client = makeClient()
    let res = await removeRoute(request(`${BASE}/${RULE}`, 'DELETE'), params(RULE))
    expect(res.status).toBe(200)
    const [written] = client.payloads('byra_task_rules', 'update') as Array<{ ended_on: string }>
    expect(written!.ended_on).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    client = makeClient({ rule: { ...RULE_ROW, ended_on: '2026-11-20' } })
    res = await removeRoute(request(`${BASE}/${RULE}`, 'DELETE'), params(RULE))
    expect(res.status).toBe(200)
    expect((await res.json()).data.rule.ended_on).toBe('2026-11-20')
    expect(wrote(client, 'byra_task_rules')).toBe(false)
  })

  it('previews a removal with ?dry_run=true, also of a rule already removed, and writes nothing', async () => {
    let client = makeClient()
    let res = await removeRoute(request(`${BASE}/${RULE}?dry_run=true`, 'DELETE'), params(RULE))
    expect(res.status).toBe(200)
    expect(JSON.stringify((await res.json()).data)).toContain('"changes":true')
    expect(wrote(client, 'byra_task_rules')).toBe(false)

    client = makeClient({ rule: { ...RULE_ROW, ended_on: '2026-11-20' } })
    res = await removeRoute(request(`${BASE}/${RULE}?dry_run=true`, 'DELETE'), params(RULE))
    expect(res.status).toBe(200)
    expect(JSON.stringify((await res.json()).data)).toContain('"changes":false')
    expect(wrote(client, 'byra_task_rules')).toBe(false)
  })
})

describe('POST /byra-tasks/:id/complete (byra-tasks.complete)', () => {
  it('400 for a day the task does not fall due on, or a date that is not one', async () => {
    for (const date of ['2026-11-27', '2026-02-31']) {
      const client = makeClient()
      const res = await completeRoute(request(`${BASE}/${RULE}/complete`, 'POST', { date }), params(RULE))
      expect(res.status, date).toBe(400)
      expect(wrote(client, 'byra_task_completions')).toBe(false)
    }
  })

  it('ticks the day done, recording the key user, and answers who and when', async () => {
    const client = makeClient()
    const res = await completeRoute(request(`${BASE}/${RULE}/complete`, 'POST', { date: THURSDAY }), params(RULE))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      rule_id: RULE,
      date: THURSDAY,
      done: { done_by_user_id: KEY_USER, done_at: '2026-11-26T13:02:00Z' },
    })
    expect(client.payloads('byra_task_completions', 'insert')).toEqual([
      { rule_id: RULE, team_id: TEAM, company_id: CLIENT, occurrence_date: THURSDAY, done_by: KEY_USER },
    ])
  })

  it('previews a tick with ?dry_run=true and writes nothing', async () => {
    const client = makeClient({ tick: null })
    const res = await completeRoute(request(`${BASE}/${RULE}/complete?dry_run=true`, 'POST', { date: THURSDAY }), params(RULE))
    expect(res.status).toBe(200)
    expect(JSON.stringify((await res.json()).data)).toContain('"changes":true')
    expect(wrote(client, 'byra_task_completions')).toBe(false)
  })

  it('is_completed false takes the tick back', async () => {
    const client = makeClient({ tick: null })
    const res = await completeRoute(request(`${BASE}/${RULE}/complete`, 'POST', { date: THURSDAY, is_completed: false }), params(RULE))
    expect(res.status).toBe(200)
    expect((await res.json()).data.done).toBeNull()
    expect(client.findCall('byra_task_completions', 'delete')).toEqual([])
  })
})
