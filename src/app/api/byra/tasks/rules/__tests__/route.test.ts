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
// Every read and write runs on the caller's own session.
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => {
    throw new Error('not used')
  }),
  createServiceClient: vi.fn(() => {
    throw new Error('not used')
  }),
}))

import { POST } from '../route'

const ALFA = '11111111-1111-4111-8111-111111111111'
const BETA = '22222222-2222-4222-8222-222222222222'
const OWNER = '33333333-3333-4333-8333-333333333333'

type ErrorBody = { error: { code: string; details?: { company_ids?: string[] } } }
type DataBody = { data: { rules: Array<{ company_id: string }> } }

const body = (extra: Record<string, unknown> = {}) => ({
  company_ids: [ALFA, BETA],
  title: '  Leverantörsreskontra ',
  note: '',
  cadence: 'weekly',
  weekday: 4,
  assignee_user_id: OWNER,
  ...extra,
})

function request(payload: unknown, raw = false): Request {
  return new Request('https://app.test/api/byra/tasks/rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ? (payload as string) : JSON.stringify(payload),
  })
}

const params = { params: Promise.resolve({}) }

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: OWNER }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  session.setTable('companies', { data: [{ id: ALFA }, { id: BETA }] })
  session.setTable('team_members', { data: { user_id: OWNER } })
  session.setTable('company_members', { data: [{ company_id: ALFA, role: 'member' }, { company_id: BETA, role: 'member' }] })
  session.setTable('byra_task_rules', (chain) => {
    const rows = chain.find((c) => c.method === 'insert')?.args[0] as Array<Record<string, unknown>>
    return { data: rows.map((row, i) => ({ id: `rule-${i}`, starts_on: '2026-11-29', ended_on: null, ...row })) }
  })
})

describe('POST /api/byra/tasks/rules', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await POST(request(body()), params)).status).toBe(401)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 403 outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    const { status, body: res } = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(status).toBe(403)
    expect(res.error.code).toBe('FORBIDDEN')
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not a task', async () => {
    for (const bad of [
      body({ company_ids: [] }),
      body({ company_ids: ['nope'] }),
      body({ title: '   ' }),
      body({ title: 'x'.repeat(201) }),
      body({ cadence: 'daily' }),
      body({ weekday: null }),
      body({ weekday: 8 }),
      body({ month_day: 15 }),
      body({ cadence: 'monthly', weekday: null }),
      body({ cadence: 'monthly', weekday: null, month_day: 32 }),
      body({ cadence: 'monthly', weekday: null, month_day: 12, month: 2 }),
      body({ cadence: 'quarterly', weekday: null, month_day: 12 }),
      body({ cadence: 'quarterly', month_day: 12, month: 2 }),
      body({ cadence: 'yearly', weekday: null, month: 3 }),
      body({ cadence: 'yearly', weekday: null, month_day: 31, month: 13 }),
      body({ assignee_user_id: undefined }),
      body({ note: 'x'.repeat(2001) }),
    ]) {
      expect((await POST(request(bad), params)).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await POST(request('{not json', true), params)).status).toBe(400)
    expect(session.findCall('byra_task_rules', 'insert')).toBeUndefined()
  })

  it("answers 404 when a company is not one of the team's clients the caller reaches", async () => {
    session.setTable('companies', { data: [{ id: ALFA }] })
    const { status, body: res } = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(status).toBe(404)
    expect(res.error.code).toBe('NOT_FOUND')
    expect(session.findCalls('companies', 'eq')).toEqual(expect.arrayContaining([['team_id', 'team-1']]))
    expect(session.findCall('companies', 'is')).toEqual(['archived_at', null])
    expect(session.findCall('byra_task_rules', 'insert')).toBeUndefined()
  })

  it('answers 400 naming the clients the owner does not reach', async () => {
    session.setTable('company_members', { data: [{ company_id: ALFA, role: 'member' }] })
    const { status, body: res } = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(status).toBe(400)
    expect(res.error.code).toBe('VALIDATION_ERROR')
    expect(res.error.details?.company_ids).toEqual([BETA])

    session.setTable('team_members', { data: null })
    const outside = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(outside.status).toBe(400)
    expect(outside.body.error.details?.company_ids).toEqual([ALFA, BETA])
    expect(session.findCall('byra_task_rules', 'insert')).toBeUndefined()
  })

  it('creates one rule per client, trimmed, with no note for an empty one', async () => {
    const { status, body: res } = await parseJsonResponse<DataBody>(await POST(request(body({ company_ids: [ALFA, BETA, ALFA] })), params))
    expect(status).toBe(201)
    expect(res.data.rules.map((r) => r.company_id)).toEqual([ALFA, BETA])
    expect(session.payloads('byra_task_rules', 'insert')).toEqual([
      [ALFA, BETA].map((companyId) => ({
        team_id: 'team-1',
        company_id: companyId,
        title: 'Leverantörsreskontra',
        note: null,
        cadence: 'weekly',
        weekday: 4,
        month_day: null,
        month: null,
        assignee_user_id: OWNER,
        // Who created it: on a session the database records the signed-in user itself.
        created_by: OWNER,
      })),
    ])
  })

  it('reads ids sent in capitals as the same clients and owner', async () => {
    // Ids with letters, so capitals differ from the lower case the database answers in.
    const LETTERS = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'
    const LETTERS_OWNER = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
    session.setTable('companies', { data: [{ id: LETTERS }, { id: BETA }] })
    session.setTable('company_members', { data: [{ company_id: LETTERS, role: 'member' }, { company_id: BETA, role: 'member' }] })
    const { status } = await parseJsonResponse(
      await POST(
        request(body({ company_ids: [LETTERS.toUpperCase(), BETA, LETTERS], assignee_user_id: LETTERS_OWNER.toUpperCase() })),
        params,
      ),
    )
    expect(status).toBe(201)
    expect(session.findCall('companies', 'in')).toEqual(['id', [LETTERS, BETA]])
    const [rows] = session.payloads('byra_task_rules', 'insert') as Array<Array<{ company_id: string; assignee_user_id: string }>>
    expect(rows!.map((r) => [r.company_id, r.assignee_user_id])).toEqual([
      [LETTERS, LETTERS_OWNER],
      [BETA, LETTERS_OWNER],
    ])
  })

  it('a monthly task names its day of the month', async () => {
    const { status } = await parseJsonResponse(await POST(request(body({ cadence: 'monthly', weekday: null, month_day: 15, note: 'Skicka före lunch' })), params))
    expect(status).toBe(201)
    expect(session.payloads('byra_task_rules', 'insert')[0]).toEqual([
      expect.objectContaining({ cadence: 'monthly', weekday: null, month_day: 15, note: 'Skicka före lunch' }),
      expect.objectContaining({ company_id: BETA }),
    ])
  })

  it('a quarterly task is kept as the first of its months, a yearly one names its month', async () => {
    const sent = async (extra: Record<string, unknown>) => {
      session.calls.length = 0
      const { status } = await parseJsonResponse(await POST(request(body({ company_ids: [ALFA], weekday: null, ...extra })), params))
      expect(status).toBe(201)
      return (session.payloads('byra_task_rules', 'insert')[0] as Array<Record<string, unknown>>)[0]
    }
    expect(await sent({ cadence: 'quarterly', month: 5, month_day: 12 })).toMatchObject({ cadence: 'quarterly', weekday: null, month: 2, month_day: 12 })
    expect(await sent({ cadence: 'yearly', month: 5, month_day: 12 })).toMatchObject({ cadence: 'yearly', weekday: null, month: 5, month_day: 12 })
  })

  it('answers 503 while the tables are not there yet', async () => {
    session.setTable('byra_task_rules', { error: { code: 'PGRST205', message: 'Could not find the table' } })
    const { status, body: res } = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(status).toBe(503)
    expect(res.error.code).toBe('TRANSIENT_ERROR')
  })
})
