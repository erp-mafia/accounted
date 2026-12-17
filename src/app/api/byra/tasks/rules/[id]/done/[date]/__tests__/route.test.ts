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

import { DELETE, PUT } from '../route'

const RULE = '44444444-4444-4444-8444-444444444444'
const ALFA = '11111111-1111-4111-8111-111111111111'
const OWNER = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE = '66666666-6666-4666-8666-666666666666'
// A Thursday: the rule below falls due on it.
const THURSDAY = '2026-11-26'

type ErrorBody = { error: { code: string } }
type DoneBody = { data: { done: { done_by: string; done_at: string } | null } }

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

function call(method: 'PUT' | 'DELETE', date = THURSDAY, id = RULE): [Request, { params: Promise<{ id: string; date: string }> }] {
  return [
    new Request(`https://app.test/api/byra/tasks/rules/${id}/done/${date}`, { method }),
    { params: Promise.resolve({ id, date }) },
  ]
}

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: OWNER }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  session.setTable('byra_task_rules', { data: RULE_ROW })
  session.setTable('byra_task_completions', (chain) =>
    chain.some((c) => c.method === 'insert')
      ? { data: { rule_id: RULE, occurrence_date: THURSDAY, done_by: OWNER, done_at: '2026-11-26T13:02:00Z' } }
      : { data: null },
  )
})

describe('PUT /api/byra/tasks/rules/:id/done/:date', () => {
  it('answers 401 without a session and 403 outside every byrå team', async () => {
    mocks.requireAuth.mockResolvedValueOnce({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await PUT(...call('PUT'))).status).toBe(401)
    mocks.membership.mockResolvedValueOnce(null)
    expect((await PUT(...call('PUT'))).status).toBe(403)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 400 for a date that is not one, and for a day the task does not fall due on', async () => {
    for (const date of ['2026-11-31', '26-11-2026', 'today']) {
      expect((await PUT(...call('PUT', date))).status, date).toBe(400)
    }
    const { status, body } = await parseJsonResponse<ErrorBody>(await PUT(...call('PUT', '2026-11-27')))
    expect(status).toBe(400)
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(session.findCall('byra_task_completions', 'insert')).toBeUndefined()
  })

  it('answers 404 for a malformed id and for a rule the caller does not reach', async () => {
    expect((await PUT(...call('PUT', THURSDAY, 'nope'))).status).toBe(404)
    session.setTable('byra_task_rules', { data: null })
    expect((await PUT(...call('PUT'))).status).toBe(404)
    expect(session.findCall('byra_task_completions', 'insert')).toBeUndefined()
  })

  it('ticks the day done and answers who and when', async () => {
    const { status, body } = await parseJsonResponse<DoneBody>(await PUT(...call('PUT')))
    expect(status).toBe(200)
    expect(body.data.done).toMatchObject({ done_by: OWNER, done_at: '2026-11-26T13:02:00Z' })
    expect(session.payloads('byra_task_completions', 'insert')).toEqual([
      { rule_id: RULE, team_id: 'team-1', company_id: ALFA, occurrence_date: THURSDAY, done_by: OWNER },
    ])
  })

  it('answers 403 for a viewer of the client, who reads its tasks but ticks none', async () => {
    session.setTable('byra_task_completions', { error: { code: '42501', message: 'new row violates row-level security policy' } })
    const { status, body } = await parseJsonResponse<ErrorBody>(await PUT(...call('PUT')))
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
  })

  it('a day already ticked keeps the first tick', async () => {
    session.setTable('byra_task_completions', (chain) =>
      chain.some((c) => c.method === 'insert')
        ? { error: { code: '23505', message: 'duplicate key' } }
        : { data: { rule_id: RULE, occurrence_date: THURSDAY, done_by: COLLEAGUE, done_at: '2026-11-26T08:00:00Z' } },
    )
    const { status, body } = await parseJsonResponse<DoneBody>(await PUT(...call('PUT')))
    expect(status).toBe(200)
    expect(body.data.done).toMatchObject({ done_by: COLLEAGUE, done_at: '2026-11-26T08:00:00Z' })
  })
})

describe('DELETE /api/byra/tasks/rules/:id/done/:date', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValueOnce({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await DELETE(...call('DELETE'))).status).toBe(401)
  })

  it('answers 404 for a rule the caller does not reach', async () => {
    session.setTable('byra_task_rules', { data: null })
    expect((await DELETE(...call('DELETE'))).status).toBe(404)
    expect(session.findCall('byra_task_completions', 'delete')).toBeUndefined()
  })

  it('takes the tick of that day back', async () => {
    const { status, body } = await parseJsonResponse<DoneBody>(await DELETE(...call('DELETE')))
    expect(status).toBe(200)
    expect(body.data.done).toBeNull()
    expect(session.findCall('byra_task_completions', 'delete')).toEqual([])
    expect(session.findCalls('byra_task_completions', 'eq').slice(0, 2)).toEqual([
      ['rule_id', RULE],
      ['occurrence_date', THURSDAY],
    ])
  })

  it('answers 403 when RLS kept the tick (a viewer of the client sees it but cannot take it back)', async () => {
    session.setTable('byra_task_completions', (chain) =>
      chain.some((c) => c.method === 'delete') ? { data: [] } : { data: { id: 'tick-1' } },
    )
    const { status, body } = await parseJsonResponse<ErrorBody>(await DELETE(...call('DELETE')))
    expect(status).toBe(403)
    expect(body.error.code).toBe('FORBIDDEN')
  })
})
