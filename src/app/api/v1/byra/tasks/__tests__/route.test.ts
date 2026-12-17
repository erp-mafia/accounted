/**
 * GET /api/v1/byra/tasks: the accounting firm's week of recurring tasks on
 * the v1 door (#4166), company-less like /portfolio.
 *
 * Static route, so Next.js 16 invokes the handler with `{ params: undefined }`.
 * The service role is a table mock answering what the database would; the
 * byrå membership and the names are mocked. Under test: auth, scope, query
 * validation, the key's allowlist and the snake_case week.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

const mocks = vi.hoisted(() => ({ membership: vi.fn(), names: vi.fn() }))

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/attribution/person-names', () => ({ resolvePersonNames: (...a: unknown[]) => mocks.names(...a) }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const TEAM = '2a7a9e8c-4c2e-4a68-9a1a-4f0f6f3f2a10'
const ALFA = '8fd5b1f4-0000-4000-8000-000000000001'
const BETA = '8fd5b1f4-0000-4000-8000-000000000002'
const SARA = '0d1d0000-0000-4000-8000-000000000003'
const JOHAN = '0d1d0000-0000-4000-8000-000000000004'
const RULE_ALFA = '5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f'
const RULE_BETA = '6c3e8d2f-4a1b-4f8c-8d6e-2b3c4d5e6f7a'

const rule = (id: string, company_id: string, title: string, weekday: number, assignee_user_id: string | null, starts_on = '2026-11-23') => ({
  id,
  company_id,
  title,
  note: null,
  cadence: 'weekly',
  weekday,
  month_day: null,
  month: null,
  assignee_user_id,
  starts_on,
  ended_on: null,
})

type Chain = Array<{ method: string; args: unknown[] }>
const inIds = (chain: Chain, column: string) =>
  (chain.find((c) => c.method === 'in' && c.args[0] === column)?.args[1] ?? []) as string[]

let db: ReturnType<typeof createTableMockSupabase>
let alfaStartsOn = '2026-11-23'

function request(query: Record<string, string> = {}): Request {
  const url = new URL('https://x.test/api/v1/byra/tasks')
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  return new Request(url, { headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } })
}
type GetCtx = Parameters<typeof GET>[1]
const staticRouteContext = () => ({ params: undefined }) as unknown as GetCtx

function key(overrides: Record<string, unknown> = {}) {
  return {
    userId: SARA,
    companyId: null,
    apiKeyId: 'ak_1',
    apiKeyName: 'Byråns agent',
    scopes: ['companies:read'],
    mode: 'live',
    allowedCompanyIds: null,
    readOnlyCompanyIds: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // Friday of week 48: Thursday's tasks are late, Monday's next week are not here.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-27T10:00:00Z'))
  alfaStartsOn = '2026-11-23'
  mockValidate.mockResolvedValue(key())
  mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'member' })
  mocks.names.mockResolvedValue(new Map([[SARA, 'Sara Lind'], [JOHAN, 'Johan Berg']]))

  db = createTableMockSupabase({
    'rpc:byra_task_clients_for': { data: [{ team_id: TEAM, company_id: ALFA }, { team_id: TEAM, company_id: BETA }] },
    companies: (chain: Chain) => ({
      data: [{ id: ALFA, name: 'Alfa AB' }, { id: BETA, name: 'Beta AB' }].filter((c) => inIds(chain, 'id').includes(c.id)),
    }),
    company_settings: { data: [] },
    team_members: { data: [{ user_id: SARA }, { user_id: JOHAN }] },
    company_members: (chain: Chain) => ({
      data: [
        { id: 'm1', company_id: ALFA, user_id: SARA, role: 'admin' },
        { id: 'm2', company_id: BETA, user_id: SARA, role: 'admin' },
        { id: 'm3', company_id: BETA, user_id: JOHAN, role: 'member' },
      ].filter((m) => inIds(chain, 'company_id').includes(m.company_id)),
    }),
    byra_task_rules: (chain: Chain) =>
      chain.some((c) => c.method === 'is' && c.args[0] === 'ended_on')
        ? {
            data: [rule(RULE_ALFA, ALFA, 'Leverantörsreskontra', 4, SARA, alfaStartsOn), rule(RULE_BETA, BETA, 'Avstämning bank', 2, null)].filter((r) =>
              inIds(chain, 'company_id').includes(r.company_id),
            ),
          }
        : { data: [] },
    byra_task_completions: (chain: Chain) => ({
      data: [{ id: 't1', rule_id: RULE_BETA, occurrence_date: '2026-11-24', done_by: JOHAN, done_at: '2026-11-24T09:30:00Z' }].filter(() =>
        inIds(chain, 'company_id').includes(BETA),
      ),
    }),
  })
  mockServiceClient.mockReturnValue(db.supabase)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GET /api/v1/byra/tasks', () => {
  it('401 when the key does not validate', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await GET(request(), staticRouteContext())).status).toBe(401)
    expect(mocks.membership).not.toHaveBeenCalled()
  })

  it('403 without companies:read, even with tasks:write', async () => {
    mockValidate.mockResolvedValue(key({ scopes: ['tasks:write'] }))
    const res = await GET(request(), staticRouteContext())
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('INSUFFICIENT_SCOPE')
    expect(mocks.membership).not.toHaveBeenCalled()
  })

  it('400 for a week that is no date and an owner that is neither a user id nor none', async () => {
    const bad: Array<Record<string, string>> = [{ week: '2026-02-31' }, { week: 'next' }, { owner: 'sara' }]
    for (const query of bad) {
      const res = await GET(request(query), staticRouteContext())
      expect(res.status, JSON.stringify(query)).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    }
    expect(mocks.membership).not.toHaveBeenCalled()
  })

  it("404 when the key's user is in no byrå team", async () => {
    mocks.membership.mockResolvedValue(null)
    const res = await GET(request(), staticRouteContext())
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('NOT_FOUND')
  })

  it('503 while the database has no access function yet', async () => {
    db.setTable('rpc:byra_task_clients_for', { error: { code: 'PGRST202', message: 'Could not find the function' } })
    const res = await GET(request(), staticRouteContext())
    expect(res.status).toBe(503)
    expect((await res.json()).error.code).toBe('TRANSIENT_ERROR')
  })

  it('answers the week by day, done and late, with the rules and the team', async () => {
    const res = await GET(request(), staticRouteContext())
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.team).toEqual({ id: TEAM, handle: expect.stringMatching(/^team_/), name: 'Byrån' })
    expect(data.week).toEqual({ start: '2026-11-23', end: '2026-11-29', label: expect.any(String), is_current: true })
    expect(data.summary).toEqual({ tasks: 2, done: 1, late: 1 })
    const tasks = data.days.flatMap((day: { tasks: unknown[] }) => day.tasks)
    expect(tasks).toEqual([
      {
        rule_id: RULE_BETA,
        company_id: BETA,
        company_name: 'Beta AB',
        title: 'Avstämning bank',
        note: null,
        due_date: '2026-11-24',
        owner_user_id: null,
        owner_name: null,
        done: { done_by_user_id: JOHAN, done_by_name: 'Johan Berg', done_at: '2026-11-24T09:30:00Z' },
        late: false,
      },
      {
        rule_id: RULE_ALFA,
        company_id: ALFA,
        company_name: 'Alfa AB',
        title: 'Leverantörsreskontra',
        note: null,
        due_date: '2026-11-26',
        owner_user_id: SARA,
        owner_name: 'Sara Lind',
        done: null,
        late: true,
      },
    ])
    expect(data.rules.map((r: { rule_id: string; cadence: string; weekday: number }) => [r.rule_id, r.cadence, r.weekday])).toEqual([
      [RULE_ALFA, 'weekly', 4],
      [RULE_BETA, 'weekly', 2],
    ])
    expect(data.people).toEqual([
      { user_id: SARA, name: 'Sara Lind', is_you: true, company_ids: [ALFA, BETA] },
      { user_id: JOHAN, name: 'Johan Berg', is_you: false, company_ids: [BETA] },
    ])
    expect(db.findCall('rpc:byra_task_clients_for', 'rpc')).toEqual([{ p_user_id: SARA, p_for_write: false }])
  })

  it('on the current week, also the tasks left undone in earlier weeks', async () => {
    alfaStartsOn = '2026-11-16'
    const { data } = await (await GET(request(), staticRouteContext())).json()
    expect(data.late.map((t: { rule_id: string; due_date: string; late: boolean }) => [t.rule_id, t.due_date, t.late])).toEqual([
      [RULE_ALFA, '2026-11-19', true],
    ])
    expect(data.summary).toEqual({ tasks: 2, done: 1, late: 2 })
  })

  it('narrows to one owner, or to the tasks without one', async () => {
    let { data } = await (await GET(request({ owner: SARA }), staticRouteContext())).json()
    expect(data.days.flatMap((d: { tasks: Array<{ rule_id: string }> }) => d.tasks.map((t) => t.rule_id))).toEqual([RULE_ALFA])
    expect(data.rules.map((r: { rule_id: string }) => r.rule_id)).toEqual([RULE_ALFA])
    ;({ data } = await (await GET(request({ owner: 'none' }), staticRouteContext())).json())
    expect(data.days.flatMap((d: { tasks: Array<{ rule_id: string }> }) => d.tasks.map((t) => t.rule_id))).toEqual([RULE_BETA])
  })

  it("stays within the key's company allowlist", async () => {
    mockValidate.mockResolvedValue(key({ allowedCompanyIds: [BETA] }))
    const { data } = await (await GET(request(), staticRouteContext())).json()
    expect(data.rules.map((r: { company_id: string }) => r.company_id)).toEqual([BETA])
    expect(data.days.flatMap((d: { tasks: Array<{ company_id: string }> }) => d.tasks.map((t) => t.company_id))).toEqual([BETA])
    expect(db.findCall('companies', 'in')).toEqual(['id', [BETA]])
  })

  it('reads another week by any day of it', async () => {
    const { data } = await (await GET(request({ week: '2026-12-02' }), staticRouteContext())).json()
    expect(data.week).toMatchObject({ start: '2026-11-30', end: '2026-12-06', is_current: false })
    expect(data.late).toEqual([])
  })
})
