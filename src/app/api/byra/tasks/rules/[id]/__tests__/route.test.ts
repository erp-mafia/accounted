import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const session = createTableMockSupabase()
const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  membership: vi.fn(),
}))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...a: unknown[]) => mocks.requireAuth(...a) }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => {
    throw new Error('not used')
  }),
}))

import { DELETE, PATCH } from '../route'

const RULE = '44444444-4444-4444-8444-444444444444'
const NEW_RULE = '55555555-5555-4555-8555-555555555555'
const ALFA = '11111111-1111-4111-8111-111111111111'
const OWNER = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE = '66666666-6666-4666-8666-666666666666'

type ErrorBody = { error: { code: string } }
type RuleBody = { data: { rule: { id: string; title: string }; replaced_rule_id: string | null } }

const RULE_ROW = {
  id: RULE,
  company_id: ALFA,
  title: 'Leverantörsreskontra',
  note: null,
  cadence: 'weekly',
  weekday: 4,
  month_day: null,
  month: null,
  assignee_user_id: OWNER,
  starts_on: '2026-11-01',
  ended_on: null,
}

function patch(payload: unknown, id = RULE): [Request, { params: Promise<{ id: string }> }] {
  return [
    new Request(`https://app.test/api/byra/tasks/rules/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ id }) },
  ]
}

function remove(id = RULE): [Request, { params: Promise<{ id: string }> }] {
  return [new Request(`https://app.test/api/byra/tasks/rules/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ id }) }]
}

/** Reads answer `read` (by the id filtered on), writes answer the row as written. */
function rules(read: Record<string, unknown> | null, successor: Record<string, unknown> | null = null) {
  session.setTable('byra_task_rules', (chain) => {
    const update = chain.find((c) => c.method === 'update')
    if (update) return { data: read ? { ...read, ...(update.args[0] as object) } : null }
    const id = chain.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
    return { data: id === NEW_RULE ? successor : read }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: OWNER }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  rules(RULE_ROW)
  session.setTable('team_members', { data: { user_id: COLLEAGUE } })
  session.setTable('company_members', { data: [{ company_id: ALFA, role: 'member' }] })
  session.setTable('rpc:reschedule_byra_task_rule', { data: NEW_RULE })
})

describe('PATCH /api/byra/tasks/rules/:id', () => {
  it('answers 401 without a session and 403 outside every byrå team', async () => {
    mocks.requireAuth.mockResolvedValueOnce({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await PATCH(...patch({ title: 'X' }))).status).toBe(401)
    mocks.membership.mockResolvedValueOnce(null)
    expect((await PATCH(...patch({ title: 'X' }))).status).toBe(403)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 400 for an empty or a half schedule', async () => {
    for (const bad of [{}, { title: '' }, { weekday: 3 }, { cadence: 'weekly' }, { cadence: 'monthly', weekday: 2 }, { assignee_user_id: 'nope' }]) {
      expect((await PATCH(...patch(bad))).status, JSON.stringify(bad)).toBe(400)
    }
  })

  it('answers 404 for a malformed id and for a rule the caller does not reach', async () => {
    expect((await PATCH(...patch({ title: 'X' }, 'nope'))).status).toBe(404)
    rules(null)
    const { status, body } = await parseJsonResponse<ErrorBody>(await PATCH(...patch({ title: 'X' })))
    expect(status).toBe(404)
    expect(body.error.code).toBe('NOT_FOUND')
    expect(session.findCalls('byra_task_rules', 'eq')).toEqual(expect.arrayContaining([['id', RULE], ['team_id', 'team-1']]))
  })

  it('answers 409 for a removed rule', async () => {
    rules({ ...RULE_ROW, ended_on: '2026-11-20' })
    const { status, body } = await parseJsonResponse<ErrorBody>(await PATCH(...patch({ title: 'X' })))
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
    expect(session.findCall('byra_task_rules', 'update')).toBeUndefined()
  })

  it('changes title, note and owner in place', async () => {
    const { status, body } = await parseJsonResponse<RuleBody>(await PATCH(...patch({ title: 'Reskontra', note: 'Ring först', assignee_user_id: COLLEAGUE })))
    expect(status).toBe(200)
    expect(body.data.replaced_rule_id).toBeNull()
    expect(body.data.rule.title).toBe('Reskontra')
    expect(session.payloads('byra_task_rules', 'update')).toEqual([{ title: 'Reskontra', note: 'Ring först', assignee_user_id: COLLEAGUE }])
    expect(session.findCall('company_members', 'eq')).toEqual(['user_id', COLLEAGUE])
    expect(session.supabase.rpc).not.toHaveBeenCalled()
  })

  it('an empty note removes it', async () => {
    rules({ ...RULE_ROW, note: 'Gammal' })
    await PATCH(...patch({ note: '' }))
    // Only the field sent is written, so a concurrent change of another field stands.
    expect(session.payloads('byra_task_rules', 'update')).toEqual([{ note: null }])
  })

  it('refuses an owner who does not reach the client', async () => {
    session.setTable('company_members', { data: [] })
    const { status } = await parseJsonResponse<ErrorBody>(await PATCH(...patch({ assignee_user_id: COLLEAGUE })))
    expect(status).toBe(400)
    expect(session.findCall('byra_task_rules', 'update')).toBeUndefined()
  })

  it('another schedule replaces the rule from today and answers the new one', async () => {
    rules(RULE_ROW, { ...RULE_ROW, id: NEW_RULE, weekday: 2, starts_on: '2026-11-29' })
    const { status, body } = await parseJsonResponse<RuleBody>(await PATCH(...patch({ cadence: 'weekly', weekday: 2, title: 'Reskontra' })))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ rule: { id: NEW_RULE }, replaced_rule_id: RULE })
    expect(session.findCall('rpc:reschedule_byra_task_rule', 'rpc')).toEqual([
      {
        p_rule_id: RULE,
        p_title: 'Reskontra',
        p_note: null,
        p_assignee_user_id: OWNER,
        p_cadence: 'weekly',
        p_weekday: 2,
        p_month_day: null,
        p_month: null,
        p_created_by: OWNER,
      },
    ])
    expect(session.findCall('byra_task_rules', 'update')).toBeUndefined()
  })

  it('answers 409 when the rule changed under the caller (the guard refuses with 22023)', async () => {
    session.setTable('rpc:reschedule_byra_task_rule', { error: { code: '22023', message: 'an ended rule takes no change' } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await PATCH(...patch({ cadence: 'monthly', month_day: 15 })))
    expect(status).toBe(409)
    expect(body.error.code).toBe('CONFLICT')
  })

  it('the same schedule alone writes nothing', async () => {
    const { status, body } = await parseJsonResponse<RuleBody>(await PATCH(...patch({ cadence: 'weekly', weekday: 4 })))
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ rule: { id: RULE }, replaced_rule_id: null })
    expect(session.findCall('byra_task_rules', 'update')).toBeUndefined()
    expect(session.supabase.rpc).not.toHaveBeenCalled()
  })

  it('the same schedule sent again changes nothing but the fields given', async () => {
    await PATCH(...patch({ cadence: 'weekly', weekday: 4, title: 'Reskontra' }))
    expect(session.supabase.rpc).not.toHaveBeenCalled()
    expect(session.payloads('byra_task_rules', 'update')).toHaveLength(1)
  })
})

describe('DELETE /api/byra/tasks/rules/:id', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValueOnce({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await DELETE(...remove())).status).toBe(401)
  })

  it('answers 404 for a malformed id and for a rule the caller does not reach', async () => {
    expect((await DELETE(...remove('nope'))).status).toBe(404)
    rules(null)
    expect((await DELETE(...remove())).status).toBe(404)
  })

  it('ends the rule today', async () => {
    const { status, body } = await parseJsonResponse<{ data: { rule: { ended_on: string } } }>(await DELETE(...remove()))
    expect(status).toBe(200)
    const [written] = session.payloads('byra_task_rules', 'update') as Array<{ ended_on: string }>
    expect(written!.ended_on).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(body.data.rule.ended_on).toBe(written!.ended_on)
  })

  it('a removed rule stays removed and nothing is written', async () => {
    rules({ ...RULE_ROW, ended_on: '2026-11-20' })
    const { status, body } = await parseJsonResponse<{ data: { rule: { ended_on: string } } }>(await DELETE(...remove()))
    expect(status).toBe(200)
    expect(body.data.rule.ended_on).toBe('2026-11-20')
    expect(session.findCall('byra_task_rules', 'update')).toBeUndefined()
  })
})
