import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextResponse } from 'next/server'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const session = createTableMockSupabase()
const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), membership: vi.fn() }))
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
const ME = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE = '44444444-4444-4444-8444-444444444444'

type ErrorBody = { error: { code: string; details?: Record<string, unknown> } }
const params = { params: Promise.resolve({}) }
const body = (extra: Record<string, unknown> = {}) => ({ company_id: ALFA, activity: ' Lön ', date: '2026-12-16', hours: 1.5, ...extra })
const request = (payload: unknown) =>
  new Request('https://app.test/api/byra/time/entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  mocks.requireAuth.mockResolvedValue({ user: { id: ME }, supabase: session.supabase, error: null })
  mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'member' })
  session.setTable('team_members', { data: [{ user_id: ME }, { user_id: COLLEAGUE }] })
  session.setTable('rpc:byra_task_clients', { data: [{ team_id: 'team-1', company_id: ALFA }] })
  session.setTable('byra_time_entries', (chain) => {
    const rows = (chain.find((c) => c.method === 'insert')?.args[0] ?? []) as Array<Record<string, unknown>>
    return { data: rows.map((row, i) => ({ id: `entry-${i}`, ...row })) }
  })
})

describe('POST /api/byra/time/entries', () => {
  it('answers 401 without a session', async () => {
    mocks.requireAuth.mockResolvedValue({ user: null, supabase: session.supabase, error: NextResponse.json({ error: 'auth' }, { status: 401 }) })
    expect((await POST(request(body()), params)).status).toBe(401)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 403 outside every byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    expect((await POST(request(body()), params)).status).toBe(403)
    expect(session.supabase.from).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not hours', async () => {
    for (const bad of [body({ hours: 0 }), body({ hours: 25 }), body({ date: '2026-02-30' }), body({ company_id: 'nope' }), body({ kind: 'absence' }), {}]) {
      expect((await POST(request(bad), params)).status, JSON.stringify(bad)).toBe(400)
    }
    expect(session.findCall('byra_time_entries', 'insert')).toBeUndefined()
  })

  it('writes the hours as the caller in their team, billed in full', async () => {
    const { status, body: res } = await parseJsonResponse<{ data: { entries: Array<Record<string, unknown>> } }>(await POST(request(body()), params))
    expect(status).toBe(201)
    expect(session.findCall('byra_time_entries', 'insert')?.[0]).toEqual([
      expect.objectContaining({ team_id: 'team-1', user_id: ME, created_by: ME, source: 'app', kind: 'client', company_id: ALFA, activity: 'Lön', worked_on: '2026-12-16', hours: 1.5, billable_hours: 1.5 }),
    ])
    expect(res.data.entries).toHaveLength(1)
  })

  it('answers 404 for a client the caller does not reach', async () => {
    session.setTable('rpc:byra_task_clients', { data: [] })
    const { status, body: res } = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(status).toBe(404)
    expect(res.error.details).toEqual({ company_ids: [ALFA] })
    expect(session.findCall('byra_time_entries', 'insert')).toBeUndefined()
  })

  it("refuses another person's hours from a member, and takes them from an owner", async () => {
    expect((await POST(request(body({ user_id: COLLEAGUE })), params)).status).toBe(403)
    mocks.membership.mockResolvedValue({ teamId: 'team-1', teamName: 'Byrån', role: 'owner' })
    expect((await POST(request(body({ user_id: COLLEAGUE })), params)).status).toBe(201)
  })

  it('answers 409 naming the locked week', async () => {
    session.setTable('byra_time_entries', { data: null, error: { code: '55000', message: 'locked' } })
    session.setTable('byra_time_weeks', { data: [{ user_id: ME, week_start: '2026-12-14' }] })
    const { status, body: res } = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(status).toBe(409)
    expect(res.error.details).toEqual({ reason: 'week_locked', locked_weeks: [{ user_id: ME, week_start: '2026-12-14' }] })
    // What the page shows is the refusal itself, not the general text of a conflict.
    expect(getErrorMessage(res, { locale: 'sv', fallback: '' })).toBe('Veckan är låst. Lås upp den för att ändra tiden.')
    expect(getErrorMessage(res, { locale: 'en', fallback: '' })).toBe('The week is locked. Unlock it to change the hours.')
  })

  it('answers 503 while the database has no register yet', async () => {
    session.setTable('byra_time_entries', { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.byra_time_entries' in the schema cache" } })
    const { status, body: res } = await parseJsonResponse<ErrorBody>(await POST(request(body()), params))
    expect(status).toBe(503)
    expect(res.error.code).toBe('TRANSIENT_ERROR')
  })
})
